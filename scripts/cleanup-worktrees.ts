/**
 * Remove finished Claude worktrees, including the ones a failed removal left
 * orphaned.
 *
 *   npx tsx scripts/cleanup-worktrees.ts --path .claude/worktrees/my-task
 *   npx tsx scripts/cleanup-worktrees.ts --sweep
 *   npx tsx scripts/cleanup-worktrees.ts --sweep --dry-run
 *
 * This is the routine route, and the one a Claude session can run: node is on
 * the default PATH, while powershell is blocked by managed settings, so the
 * .ps1 next to this file could only ever be run by hand.
 *
 * A folder whose files are still locked is NOT a problem to report. The thing
 * holding it open is a dev server or test run that outlived its task, and
 * stopping it needs the process list (PowerShell or wmic, both blocked) - but
 * it does exit eventually, and then the folder deletes like any other. So a
 * locked folder is unregistered from git, marked ready for deletion, and
 * picked up by the next run of this script, which starts by retrying every
 * marked folder. Nothing is left for the user to do, and the marked folders
 * are not worth mentioning to them: they are bookkeeping, already detached
 * from git, and they clear themselves.
 *
 * What it does, and why in this order:
 *
 *  0. Retry every folder already marked ready for deletion. Quiet about the
 *     ones that are still locked - that is the normal case, not news.
 *  1. A worktree git reports as LOCKED belongs to a live session: never
 *     touched, not even by name.
 *  2. Every directory junction/symlink anywhere in the folder is unlinked
 *     BEFORE git or the recursive delete run. Both follow them, and they sit
 *     deep: `npm install` inside a worktree leaves functions/node_modules/
 *     meltdown pointing at the worktree root (a cycle git dies in with
 *     "Filename too long"), and a link into the MAIN checkout would have its
 *     target's contents deleted. The walk never descends into a link; if some
 *     folder cannot be listed, nothing is deleted, since a link could be
 *     hiding under it.
 *  3. `git worktree remove --force` to unregister. A failure here (a locked
 *     file) is reported, not fatal - step 4 deletes whatever git left behind.
 *  4. Recursive delete, retried briefly for the transient locks antivirus or
 *     the indexer take, then `git worktree prune`.
 *  5. Anything still there: detach it from git and mark it (step 0's input).
 *     Detaching matters - it frees the branch, so the caller can finish the
 *     workflow and delete it, and keeps `git worktree list` honest.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const sweep = args.includes('--sweep');
const pathIdx = args.indexOf('--path');
const pathArg = pathIdx >= 0 ? args[pathIdx + 1] : undefined;

if (!pathArg && !sweep) {
  console.log('Give --path <worktree folder> or --sweep (add --dry-run to preview).');
  process.exit(2);
}

/** git, captured. Returns null on a non-zero exit instead of throwing. */
function git(argv: string[]): string | null {
  try {
    return execFileSync('git', argv, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return null;
  }
}

const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])?.trim();
if (!commonDir) {
  console.error('Not in a git repository (git rev-parse failed).');
  process.exit(1);
}
const repo = commonDir.replace(/[\\/]\.git$/, '').replace(/\//g, path.sep);
const worktreesDir = path.join(repo, '.claude', 'worktrees');

interface Worktree { path: string; locked: boolean }

/** `git worktree list --porcelain`: "worktree <path>" blocks, "locked" inside. */
function worktrees(): Worktree[] {
  const out = git(['-C', repo, 'worktree', 'list', '--porcelain']) ?? '';
  const list: Worktree[] = [];
  let cur: Worktree | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (cur) list.push(cur);
      cur = { path: path.resolve(line.slice(9).replace(/\//g, path.sep)), locked: false };
    } else if (line.startsWith('locked') && cur) {
      cur.locked = true;
    }
  }
  if (cur) list.push(cur);
  return list;
}

const samePath = (a: string, b: string): boolean =>
  a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

/**
 * Dropped in a folder that could not be deleted because something still held
 * its files open. Its presence is the whole queue - no state file to get out
 * of step with what is on disk, and a folder someone made under
 * .claude/worktrees by hand is never touched because it will not have one.
 */
const MARKER = '.ready-for-deletion';

/**
 * Detach a folder from git and mark it for a later run.
 *
 * Detaching is the point: `git worktree remove` failed, so git still has it
 * registered, which pins its branch and leaves `git worktree list` claiming a
 * worktree that is really just debris. The registration lives in a handful of
 * small files under .git/worktrees/<name> which are never the locked ones, so
 * this part always works even when the delete cannot.
 */
function deferDeletion(full: string, quiet: boolean): void {
  // The worktree's .git is a one-line file pointing at its admin directory.
  let adminDir: string | null = null;
  try {
    const m = /gitdir:\s*(.+)/.exec(fs.readFileSync(path.join(full, '.git'), 'utf-8'));
    if (m) adminDir = path.resolve(m[1].trim().replace(/\//g, path.sep));
  } catch { /* already detached, or the .git file is gone */ }

  try { fs.rmSync(path.join(full, '.git'), { force: true }); } catch { /* best effort */ }
  if (adminDir && fs.existsSync(adminDir)) {
    try { fs.rmSync(adminDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  git(['-C', repo, 'worktree', 'prune']);

  try {
    fs.writeFileSync(path.join(full, MARKER),
      `Files here were locked by a process that outlived its task, so deletion ` +
      `was deferred on ${new Date().toISOString()}.\n` +
      `Already detached from git. cleanup-worktrees.ts deletes it on a later run.\n`);
  } catch { /* if even this fails, --sweep still catches the orphan */ }

  if (!quiet) {
    console.log(`deferred ${full} - files still locked, will be deleted on a later run`);
  }
}

/** Folders under .claude/worktrees already marked ready for deletion. */
function markedFolders(): string[] {
  if (!fs.existsSync(worktreesDir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(worktreesDir, entry.name);
    if (fs.existsSync(path.join(full, MARKER))) out.push(full);
  }
  return out;
}

/**
 * Every directory junction/symlink under `root`, found without following any
 * of them. `unlisted` collects folders that could not be read - a link may be
 * hiding under one, so the caller must not delete anything if it is non-empty.
 */
function findLinks(root: string): { links: string[]; unlisted: string[] } {
  const links: string[] = [];
  const unlisted: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      unlisted.push(`${dir}: ${(e as Error).message}`);
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      // isSymbolicLink() is true for a Windows junction too. Checked BEFORE
      // descending, so the walk never crosses one.
      if (entry.isSymbolicLink()) links.push(full);
      else if (entry.isDirectory()) stack.push(full);
    }
  }
  return { links, unlisted };
}

function removeWorktreeFolder(dir: string, opts: { quiet?: boolean } = {}): void {
  const quiet = opts.quiet ?? false;
  const full = path.resolve(dir);
  const wt = worktrees().find(w => samePath(w.path, full));

  if (wt?.locked) {
    console.log(`SKIP ${full} - git has it LOCKED (a live session is using it)`);
    return;
  }
  // Deleting the folder this script is running out of would pull node_modules
  // and tsx out from under it mid-run. Run it from the main checkout.
  const cwd = process.cwd();
  if (samePath(cwd, full) || cwd.toLowerCase().startsWith(full.toLowerCase() + path.sep)) {
    console.log(`SKIP ${full} - this script is running out of it; run it from ${repo}`);
    return;
  }

  if (fs.existsSync(full)) {
    const { links, unlisted } = findLinks(full);
    if (unlisted.length > 0) {
      for (const u of unlisted) console.log(`  cannot list ${u}`);
      console.log(`LEFT ${full} - not every folder could be checked for links, ` +
        `so nothing was deleted`);
      return;
    }
    for (const link of links) {
      let target = '?';
      try { target = fs.readlinkSync(link); } catch { /* report it as unknown */ }
      console.log(`  unlink ${link} -> ${target}`);
      if (dryRun) continue;
      // A directory reparse point comes off with rmdir; unlink is for a file
      // symlink. Try both before giving up, so one odd link cannot strand the
      // whole removal.
      try {
        fs.rmdirSync(link);
      } catch {
        try { fs.unlinkSync(link); } catch (e) {
          console.log(`  could not unlink ${link}: ${(e as Error).message}`);
          console.log(`LEFT ${full} - a link survived, and deleting the folder ` +
            `would follow it`);
          return;
        }
      }
    }
  }

  if (dryRun) {
    console.log(`  would delete ${full}`);
    return;
  }

  // Unregister if git still knows it; a locked file here is not fatal - the
  // delete below, and failing that the deferral, carry on without it.
  if (wt) git(['-C', repo, 'worktree', 'remove', '--force', full]);

  try {
    // Node's own retry loop covers the brief antivirus/indexer locks.
    fs.rmSync(full, { recursive: true, force: true, maxRetries: 6, retryDelay: 2000 });
  } catch {
    // Expected when a process holds a file open: deferred just below. No
    // message - the deferral line is the one worth printing.
  }

  if (fs.existsSync(full)) {
    deferDeletion(full, quiet);
    return;
  }

  console.log(`removed ${full}`);
  // Drop git's record too, in case the remove above failed before unregistering.
  git(['-C', repo, 'worktree', 'prune']);
}

/**
 * Step 0: retry what earlier runs deferred. A folder that is STILL locked
 * stays marked and says nothing - that is the normal case and reporting it
 * every run is the noise this whole mechanism exists to remove. Only the
 * folders that finally go are worth a line.
 */
function retryDeferred(skip?: string): void {
  for (const full of markedFolders()) {
    if (skip && samePath(full, skip)) continue;
    if (dryRun) {
      console.log(`  would retry deferred ${full}`);
      continue;
    }
    removeWorktreeFolder(full, { quiet: true });
  }
}

if (pathArg) {
  if (!fs.existsSync(pathArg)) {
    console.error(`No such folder: ${pathArg}`);
    process.exit(1);
  }
  // This folder first, then everything an earlier run deferred - which may
  // well be free by now. (This order so the caller's own folder is handled
  // before the housekeeping, and so the existence check above cannot be
  // invalidated by a retry deleting it first.)
  removeWorktreeFolder(pathArg);
  retryDeferred(path.resolve(pathArg));
} else {
  retryDeferred();
  if (!fs.existsSync(worktreesDir)) {
    console.log(`no ${worktreesDir}`);
    process.exit(0);
  }
  const registered = worktrees();
  for (const entry of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(worktreesDir, entry.name);
    if (registered.some(w => samePath(w.path, full))) continue;
    // A marked folder is an orphan by construction (deferral detaches it from
    // git), and retryDeferred above has already had its turn quietly. Reporting
    // it here as an orphan too would put the noise straight back.
    if (fs.existsSync(path.join(full, MARKER))) continue;
    console.log(`orphan ${full}`);
    removeWorktreeFolder(full);
  }
}
