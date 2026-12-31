/**
 * Wait for the full suite to have run on a commit that landed on master, and
 * say how it went.
 *
 *   npx tsx scripts/await-suite.ts <commit>
 *
 * For a session to start in the BACKGROUND once it has landed: it wakes the
 * session when it exits. 0: passed. 1: master is failing, with the commits that
 * broke it. 2: no answer in the time given (--minutes, default 110).
 *
 * It asks origin's tags only (scripts/ci-master.ts moves them), so it needs no
 * GitHub login, and writes nothing in the checkout it runs from. Runs are not
 * one per commit: the answer comes from the first that INCLUDES this one.
 */
import { execFileSync, spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const mi = args.indexOf('--minutes');
const minutes = mi >= 0 ? Number(args[mi + 1]) : 110;
const named = args.find((a, i) => !a.startsWith('--') && !(mi >= 0 && i === mi + 1));
if (!named || !(minutes > 0)) {
  console.error('Usage: npx tsx scripts/await-suite.ts <commit> [--minutes 110]');
  process.exit(2);
}
const git = (...a: string[]): string =>
  execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = git('rev-parse', '--verify', `${named}^{commit}`);

/** Whether the commit a tag points at includes ours. */
function includesOurs(tag: string): boolean {
  const r = spawnSync('git', ['merge-base', '--is-ancestor', commit, `${tag}^{commit}`], { encoding: 'utf8' });
  if (r.status !== 0 && r.status !== 1) throw new Error(r.stderr);
  return r.status === 0;
}

/** The answer origin's tags give now, if they give one. */
function answer(): number | undefined {
  const tags = new Map(git('ls-remote', 'origin', 'refs/tags/last-green', 'refs/tags/last-red')
    .split('\n').filter(Boolean).map(l => l.split(/\s+/) as [string, string]).map(([id, ref]) => [ref, id]));
  if (tags.size > 0) git('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ...tags.keys());
  const green = tags.get('refs/tags/last-green'), red = tags.get('refs/tags/last-red');
  if (green && includesOurs(green)) {
    console.log(`The full suite passed with ${commit.slice(0, 12)} in it.`);
    return 0;
  }
  if (red && includesOurs(red)) {
    console.log(`Master is failing the full suite, with ${commit.slice(0, 12)} in it.\n\n` +
      `${git('cat-file', 'tag', red).split('\n\n').slice(1).join('\n\n')}\n\n` +
      'If one of the commits named is yours, fix it and land the fix. If none is, there is nothing for you to do.');
    return 1;
  }
  return undefined;
}

const deadline = Date.now() + minutes * 60_000;
let failures = 0;
for (;;) {
  try {
    const code = answer();
    if (code !== undefined) process.exit(code);
    failures = 0;
  } catch (e) {
    // The network may drop out for a while; anything lasting is worth hearing about.
    if (++failures === 10) throw e;
  }
  if (Date.now() > deadline) {
    console.log(`No full suite run has finished with ${commit.slice(0, 12)} in it after ${minutes} minutes. ` +
      'Look at GitHub, Actions, Full suite. (Has the commit been pushed to master?)');
    process.exit(2);
  }
  await new Promise(r => setTimeout(r, 30_000));
}
