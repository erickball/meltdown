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
 * .ps1 next to this file could only ever be run by hand. The one thing that
 * genuinely needs the .ps1 is STOPPING a process that holds the folder open
 * (enumerating command lines needs PowerShell or wmic, both blocked) - so if
 * files are still locked after this script has done everything it can, it
 * says so and prints the exact command to finish the job.
 *
 * What it does, and why in this order:
 *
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

function removeWorktreeFolder(dir: string): void {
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

  // Unregister if git still knows it; a locked file here is reported, not fatal.
  if (wt) {
    const out = git(['-C', repo, 'worktree', 'remove', '--force', full]);
    if (out === null) console.log(`  git worktree remove failed (continuing to delete)`);
  }

  try {
    // Node's own retry loop covers the brief antivirus/indexer locks.
    fs.rmSync(full, { recursive: true, force: true, maxRetries: 6, retryDelay: 2000 });
  } catch (e) {
    console.log(`  FAILED: ${(e as Error).message}`);
  }

  if (fs.existsSync(full)) {
    console.log(`LEFT ${full} - still locked.`);
    console.log(`  Something is running out of that folder (a dev server or test ` +
      `run started there outlives the task and holds its files open). Stopping it ` +
      `needs the process list, which needs PowerShell - blocked for Claude by ` +
      `managed settings. Run this by hand to finish:`);
    console.log(`    powershell -File scripts\\cleanup-worktrees.ps1 -Path ${full}`);
    return;
  }

  console.log(`removed ${full}`);
  // Drop git's record too, in case the remove above failed before unregistering.
  git(['-C', repo, 'worktree', 'prune']);
}

if (pathArg) {
  if (!fs.existsSync(pathArg)) {
    console.error(`No such folder: ${pathArg}`);
    process.exit(1);
  }
  removeWorktreeFolder(pathArg);
} else {
  if (!fs.existsSync(worktreesDir)) {
    console.log(`no ${worktreesDir}`);
    process.exit(0);
  }
  const registered = worktrees();
  for (const entry of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(worktreesDir, entry.name);
    if (registered.some(w => samePath(w.path, full))) continue;
    console.log(`orphan ${full}`);
    removeWorktreeFolder(full);
  }
}
