/**
 * Which branches GitHub deletes once master has passed (lib/landed-branches.ts),
 * on an origin made for the purpose in a temporary folder.
 *
 *   npx tsx scripts/test-landed-branches.ts   (also part of `npm test`)
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, assert, report } from './lib/sim-harness';
import { deleteLandedBranches } from './lib/landed-branches';
import { git } from './lib/suite-state';

const home = process.cwd(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landed-'));
try {
  git('init', '--quiet', '--bare', path.join(dir, 'origin'));
  git('init', '--quiet', path.join(dir, 'work'));
  process.chdir(path.join(dir, 'work'));
  git('remote', 'add', 'origin', path.join(dir, 'origin'));
  const commit = (message: string, parent?: string): string => git('-c', 'user.name=t', '-c', 'user.email=t@example.com',
    'commit-tree', git('hash-object', '-t', 'tree', '-w', '--stdin'), ...(parent ? ['-p', parent] : []), '-m', message);
  const first = commit('first'), passed = commit('passed', first), newer = commit('landed since', passed), apart = commit('not landed', first);
  const put = (id: string, ...names: string[]): string => git('push', '--quiet', '--force', 'origin', ...names.map(n => `${id}:refs/heads/${n}`));
  const branches = (): string => git('ls-remote', '--heads', 'origin').split('\n').map(l => l.split('refs/heads/')[1]).sort().join(' ');

  put(newer, 'master', 'claude/landed-since');
  put(passed, 'claude/landed', 'worktree-landed', 'claims/abc', 'xe100');
  put(first, 'claude/landed-long-ago');
  put(apart, 'claude/at-work', 'worktree-at-work');

  test('a session\'s branch goes once all of it is in what passed, and no other branch does', () => {
    const deleted = deleteLandedBranches(passed).sort().join(' ');
    assert(deleted === 'claude/landed claude/landed-long-ago worktree-landed', `deleted ${deleted}`);
    const left = branches();
    assert(left === 'claims/abc claude/at-work claude/landed-since master worktree-at-work xe100', `left ${left}`);
  });
  test('with nothing landed, nothing happens', () => {
    const before = branches();
    assert(deleteLandedBranches(passed).length === 0 && branches() === before, `left ${branches()}`);
  });
} finally {
  process.chdir(home);
  fs.rmSync(dir, { recursive: true, force: true });
}
report('landed branches');
