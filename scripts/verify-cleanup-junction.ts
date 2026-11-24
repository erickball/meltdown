/**
 * A junction inside a doomed worktree folder must be UNLINKED, not followed.
 * If it were followed, the removal would empty the junction's target - in real
 * use, the main checkout's node_modules. This is the one genuinely destructive
 * failure mode cleanup-worktrees.ts has, so it is worth being able to re-check:
 *
 *   npx tsx scripts/verify-cleanup-junction.ts
 *
 * Deliberately NOT in the TESTS list in run-tests.ts: it creates and deletes
 * real folders under .claude/worktrees, and the suite runs 12-wide in a tree
 * other sessions are also making worktrees in. Run it by hand after touching
 * the cleanup script.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wtjunction-'));
const precious = path.join(scratch, 'precious');
fs.mkdirSync(precious);
fs.writeFileSync(path.join(precious, 'do-not-delete.txt'), 'this must survive');

// A fake orphaned worktree folder with a junction buried two levels down.
const repo = process.cwd();
const doomed = path.join(repo, '.claude', 'worktrees', 'junction-test');
fs.mkdirSync(path.join(doomed, 'functions', 'node_modules'), { recursive: true });
fs.writeFileSync(path.join(doomed, 'ordinary.txt'), 'deleted with the folder');
fs.symlinkSync(precious, path.join(doomed, 'functions', 'node_modules', 'meltdown'), 'junction');

console.log('before:', fs.readdirSync(precious), '| junction exists:',
  fs.existsSync(path.join(doomed, 'functions', 'node_modules', 'meltdown')));

const out = execFileSync('npx', ['tsx', 'scripts/cleanup-worktrees.ts', '--path', doomed],
  { encoding: 'utf-8', cwd: repo, shell: true });
console.log(out.trim());

const survived = fs.existsSync(path.join(precious, 'do-not-delete.txt'));
const doomedGone = !fs.existsSync(doomed);
console.log(`\ntarget file survived: ${survived}`);
console.log(`doomed folder gone:   ${doomedGone}`);
fs.rmSync(scratch, { recursive: true, force: true });
if (!survived) { console.error('\nFAIL: the junction was followed and its target emptied'); process.exit(1); }
if (!doomedGone) { console.error('\nFAIL: the worktree folder was not removed'); process.exit(1); }
console.log('\nPASS');
