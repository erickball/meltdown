/**
 * A worktree whose files are locked must be deferred (detached from git,
 * marked, folder left behind), and then actually deleted by a LATER run, with
 * no one asked to do anything.
 *
 *   npx tsx scripts/verify-defer.ts
 *
 * Deliberately NOT in the TESTS list in run-tests.ts, like
 * verify-cleanup-junction.ts: it creates real git worktrees in the MAIN
 * checkout's .claude/worktrees and spawns a process, which does not belong in
 * a suite that runs 12-wide in a tree other sessions share. Run it by hand
 * after touching the cleanup script.
 *
 * The lock is a child process whose working directory IS the worktree -
 * Windows will not delete a folder that is some process's cwd, and that is
 * exactly the real case (a dev server started from the worktree). Holding an
 * open file handle does NOT work: libuv passes FILE_SHARE_DELETE, so the
 * delete succeeds anyway.
 *
 * Scoped to --path on its own folders on purpose: --sweep resolves to the
 * MAIN checkout's .claude/worktrees (git-common-dir) and would clear every
 * other session's orphans as a side effect.
 */
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const repo = process.cwd();
const MARKER = '.ready-for-deletion';
// The script resolves its worktrees dir from git-common-dir, i.e. the MAIN
// checkout's .claude/worktrees - which is where EnterWorktree really puts
// them. The test folders have to live there too, or the deferred-retry scan
// (which looks exactly there) will not see them.
const mainRepo = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
  { encoding: 'utf-8', cwd: repo }).trim().replace(/[\\/]\.git$/, '').replace(/\//g, path.sep);
const locked = path.join(mainRepo, '.claude', 'worktrees', 'defer-locked');
const other = path.join(mainRepo, '.claude', 'worktrees', 'defer-other');
const clean = (s: string) =>
  s.split('\n').filter(l => l.trim() && !/Deprecation|trace-deprecation/.test(l)).join('\n');
const run = (argv: string[]) => clean(
  execFileSync('npx', ['tsx', 'scripts/cleanup-worktrees.ts', ...argv],
    { encoding: 'utf-8', cwd: repo, shell: true }));
const git = (argv: string[]) =>
  execFileSync('git', argv, { encoding: 'utf-8', cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });

git(['worktree', 'add', locked, '-b', 'defer-locked-br', 'master']);
git(['worktree', 'add', other, '-b', 'defer-other-br', 'master']);

// Park a process with its cwd inside the doomed worktree.
const holder = path.join(os.tmpdir(), `hold-${process.pid}.js`);
fs.writeFileSync(holder, 'setTimeout(() => {}, 600000);\n');
const child = spawn(process.execPath, [holder], { cwd: locked, detached: true, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 1500));

console.log('--- run 1: remove the locked worktree ---');
console.log(run(['--path', locked]));
const stillThere = fs.existsSync(locked);
const marked = fs.existsSync(path.join(locked, MARKER));
const detached = !git(['worktree', 'list']).includes('defer-locked');
let branchFreed = true;
try { git(['branch', '-D', 'defer-locked-br']); } catch { branchFreed = false; }
console.log(`folder left behind:  ${stillThere}`);
console.log(`marked for deletion: ${marked}`);
console.log(`detached from git:   ${detached}`);
console.log(`branch deletable:    ${branchFreed}`);

// The stray process exits. The next ordinary cleanup of some OTHER worktree
// should sweep the marked one up on its way past, unprompted.
child.kill();
await new Promise(r => setTimeout(r, 2000));

console.log('\n--- run 2: remove an unrelated worktree; the marked one should go too ---');
console.log(run(['--path', other]));
const lockedGone = !fs.existsSync(locked);
const otherGone = !fs.existsSync(other);
console.log(`previously-locked folder gone: ${lockedGone}`);
console.log(`the requested folder gone:     ${otherGone}`);

fs.rmSync(holder, { force: true });
for (const b of ['defer-locked-br', 'defer-other-br']) {
  try { git(['branch', '-D', b]); } catch { /* already gone */ }
}
const ok = stillThere && marked && detached && branchFreed && lockedGone && otherGone;
console.log(ok ? '\nPASS' : '\nFAIL');
process.exit(ok ? 0 : 1);
