import { spawnSync } from 'node:child_process';
import { git, includes } from './suite-state';

/** The branches sessions work on: what a cloud session and a worktree are given. */
const SESSION_BRANCHES = ['refs/heads/claude/*', 'refs/heads/worktree-*'];

/**
 * Delete from origin every session's branch with nothing on it that `commit`
 * does not have. Returns what was deleted, by name.
 *
 * Cloud sessions may push branches but not delete them, so GitHub does it
 * (ci-master.ts). A session still at work loses nothing: its next push makes the
 * branch again. One that pushes between the look and the delete keeps its branch:
 * origin deletes it only if it is still where it was seen.
 */
export function deleteLandedBranches(commit: string): string[] {
  const seen = git('ls-remote', 'origin', ...SESSION_BRANCHES).split('\n').filter(Boolean).map(l => l.split(/\s+/));
  if (seen.length === 0) return [];
  git('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ...seen.map(([id]) => id));
  const deleted: string[] = [];
  for (const [id, ref] of seen) {
    if (!includes(commit, id)) continue;
    const push = spawnSync('git', ['push', '--quiet', `--force-with-lease=${ref}:${id}`, 'origin', `:${ref}`], { encoding: 'utf8' });
    const name = ref.replace('refs/heads/', '');
    if (push.status === 0) deleted.push(name); else console.log(`Left ${name} where it is: ${push.stderr.trim()}`);
  }
  return deleted;
}
