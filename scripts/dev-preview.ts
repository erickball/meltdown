/**
 * A dev server on `xenergy` plus whatever branches you name, for looking at
 * finished work before it lands.
 *
 *   npm run preview                      # xenergy as it stands
 *   npm run preview -- slab-frame        # xenergy + that branch
 *   npm run preview -- fix-a fix-b       # and more than one
 *   npm run preview -- --port 3011 fix-a
 *
 * WHY THIS EXISTS, rather than a long-lived `dev` branch. What there is to
 * look at is almost never a branch: generic work is branched off `master`,
 * which deliberately carries no Xe-100 presets, so a feature branch on its own
 * cannot show the plant the work is meant to be judged against. The tree worth
 * serving is `xenergy` WITH that branch merged in - and no branch is that
 * tree.
 *
 * A standing `dev` branch could be, but it would have to be based on
 * `xenergy` to hold the design data, and that makes it a one-way door: see
 * claude.md on branching. Anything authored on it could never reach `master`.
 * That is how 147 commits got stranded, and a branch whose whole purpose is to
 * be convenient is exactly the one people would author on.
 *
 * So the preview tree is DISPOSABLE and nothing is ever authored in it. It
 * sits on a detached HEAD, is rebuilt from scratch on every run, and its merge
 * commits belong to no branch - so it cannot drift out of sync, and there is
 * nothing in it that could be forgotten about. Rebuild it by running this
 * again; it is a snapshot, not a live view.
 *
 * It does NOT need its own Jack: the proxy on 3001 accepts any local dev
 * server, so the one already running serves this too.
 */
import { execFileSync } from 'child_process';
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import * as path from 'path';

const PREVIEW_DIR = path.join('.claude', 'worktrees', 'preview');
const BASE = 'xenergy';

const args = process.argv.slice(2);
let port = '3010';
const branches: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') { port = args[++i]; continue; }
  branches.push(args[i]);
}

const git = (cwd: string, ...a: string[]): string =>
  execFileSync('git', a, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Fails loudly rather than serving a tree that is not what was asked for. */
function die(message: string): never {
  console.error(`\n[preview] ${message}\n`);
  process.exit(1);
}

const root = process.cwd();
if (!existsSync(path.join(root, '.git'))) {
  die(`run this from the main checkout - ${root} is not it. A worktree-isolated ` +
    `session cannot: it has to manage a worktree of the shared checkout, which ` +
    `its own git is pinned away from. ExitWorktree first, or run it yourself.`);
}

for (const b of branches) {
  try { git(root, 'rev-parse', '--verify', `${b}^{commit}`); }
  catch { die(`there is no branch '${b}'. Local branches:\n` +
    git(root, 'branch', '--format=%(refname:short)')); }
}

// Reuse the worktree if it is already there. Deliberately never removed: an
// npm install inside a worktree leaves directory junctions behind, and git
// follows them on removal - see the cleanup-worktrees warning in claude.md.
// Resetting it in place reaches the same state with none of that risk.
if (!existsSync(path.join(root, PREVIEW_DIR))) {
  console.log(`[preview] creating ${PREVIEW_DIR}`);
  git(root, 'worktree', 'add', '--detach', PREVIEW_DIR, BASE);
}
const dir = path.join(root, PREVIEW_DIR);

console.log(`[preview] resetting to ${BASE}`);
git(dir, 'reset', '--hard');
git(dir, 'clean', '-fd');
git(dir, 'checkout', '--detach', BASE);
console.log(`[preview]   ${BASE} is at ${git(dir, 'log', '--oneline', '-1')}`);

for (const b of branches) {
  console.log(`[preview] merging ${b}`);
  try {
    git(dir, 'merge', '--no-edit', b);
  } catch {
    const conflicted = (() => {
      try { return git(dir, 'diff', '--name-only', '--diff-filter=U'); } catch { return ''; }
    })();
    try { git(dir, 'merge', '--abort'); } catch { /* nothing to abort */ }
    die(`'${b}' does not merge cleanly into ${BASE}:\n${conflicted}\n\n` +
      `Do NOT resolve it here: the preview's commits belong to no branch and ` +
      `are thrown away on the next run, so the resolution would be lost and ` +
      `the same conflict would come back at the real merge.\n` +
      `If the conflict is with something only ${BASE} has - package.json's ` +
      `scripts block is the usual one - then this is the conflict the ` +
      `master-into-${BASE} merge will hit, and resolving it there is the ` +
      `answer; land the branch on master and resolve once. If it is with work ` +
      `that has reached master since you branched, merge master into your ` +
      `branch and try again.`);
  }
  console.log(`[preview]   ${b} is at ${git(root, 'log', '--oneline', '-1', b)}`);
}

console.log(
  `\n[preview] serving ${branches.length ? `${BASE} + ${branches.join(' + ')}` : BASE} ` +
  `on http://localhost:${port}/\n` +
  `[preview] this is a SNAPSHOT - run the command again to pick up new commits\n`);

const vite = spawn('npx', ['vite', '--port', port, '--strictPort'], {
  cwd: dir, stdio: 'inherit', shell: true,
});
vite.on('exit', code => process.exit(code ?? 0));
