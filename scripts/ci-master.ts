/**
 * The full suite on a commit that has landed on master, and what follows from it.
 *
 *   node scripts/ci-master.ts        run by .github/workflows/full-suite.yml
 *
 * Runs in a DISPOSABLE checkout: it checks out old commits, pushes a tag and
 * writes issues. It refuses to start outside GitHub Actions.
 *
 *  - Everything passes: the `last-green` tag moves to this commit, and the
 *    open "master is failing" issue, if there is one, is closed.
 *  - Something fails: it is run again by itself. If it passes then, no commit
 *    can be blamed and the test itself is the problem: it gets its own issue,
 *    and does not hold the tag back.
 *  - It fails again: `git bisect` between last-green and here, running only
 *    that test, finds the commit. One issue holds the current state of master;
 *    it is rewritten by each failing run rather than joined by another. The
 *    same text goes out as the message of the `last-red` tag, on the commit that
 *    failed, which is what a session waiting on its change reads (await-suite.ts).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const TAG = 'last-green';
const RED_TAG = 'last-red';
const BROKEN_TITLE = 'Master is failing the full test suite';
const TYPECHECK = 'typecheck';

if (process.env.GITHUB_ACTIONS !== 'true') {
  throw new Error('ci-master.ts checks out old commits, moves a tag and writes issues: it runs in ' +
    'GitHub Actions only. For the suite itself use `npm test`.');
}
const repo = process.env.GITHUB_REPOSITORY!;
const owner = process.env.GITHUB_REPOSITORY_OWNER!;
const runUrl = `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`;

const git = (...a: string[]): string => execFileSync('git', a, { encoding: 'utf8' }).trim();
const gh = (...a: string[]): string => execFileSync('gh', a, { encoding: 'utf8' }).trim();
const succeeds = (cmd: string, a: string[]): boolean => spawnSync(cmd, a, { stdio: 'ignore' }).status === 0;
/** A commit as an issue shows it. Subjects are code spans: an @ or # in one is not a mention. */
const describe = (c: string): string => `${c} \`${git('log', '-1', '--format=%s', c).replace(/`/g, "'")}\``;
/** The commit to blame, with the Claude session that wrote it if it says. */
function blame(c: string): string {
  const session = git('log', '-1', '--format=%(trailers:key=Claude-Session,valueonly)', c)
    .split('\n').find(l => /^https:\/\/claude\.ai\/[\w/-]+$/.test(l));
  return `broken by ${describe(c)}${session ? `, written in [this session](${session})` : ''}`;
}

const head = git('rev-parse', 'HEAD');

// --- one test at one commit -------------------------------------------------

let installed = git('rev-parse', 'HEAD:package-lock.json');
/** node_modules as this checkout's lock file wants it. False if it will not install. */
function installDependencies(): boolean {
  const wanted = git('rev-parse', 'HEAD:package-lock.json');
  if (wanted === installed) return true;
  installed = '';
  if (!succeeds('npm', ['ci'])) return false;
  installed = wanted;
  return true;
}

type Outcome = 'good' | 'bad' | 'skip';
function runHere(test: string): Outcome {
  if (!installDependencies()) return 'skip';
  if (test === TYPECHECK) return succeeds('npm', ['run', 'typecheck']) ? 'good' : 'bad';
  // Older than the test itself: whatever broke it came later.
  if (!existsSync(test)) return 'good';
  return succeeds(process.execPath, ['--import', 'tsx', test]) ? 'good' : 'bad';
}
function runAt(commit: string, test: string): Outcome {
  git('checkout', '--quiet', '--force', '--detach', commit);
  const outcome = runHere(test);
  console.log(`  ${outcome.padEnd(4)} ${test} at ${describe(commit)}`);
  return outcome;
}

// --- which commit broke it --------------------------------------------------

/** Commits already found to have broken something in this run. */
const culprits: string[] = [];

function whoBroke(test: string, green: string): string {
  if (runAt(green, test) !== 'good') {
    return `it also fails at ${TAG} (${describe(green)}), so no commit since broke it: ` +
      'something outside the repository changed, or it passes only sometimes';
  }
  // One commit usually breaks several tests, and asking about it takes two runs.
  for (const c of culprits) {
    if (runAt(c, test) === 'bad' && runAt(`${c}^`, test) === 'good') return blame(c);
  }
  git('checkout', '--quiet', '--force', '--detach', head);
  let out = git('bisect', 'start', head, green);
  try {
    for (;;) {
      const found = /^([0-9a-f]{40}) is the first bad commit/m.exec(out);
      if (found) {
        culprits.push(found[1]);
        return blame(found[1]);
      }
      const at = git('rev-parse', 'HEAD');
      const step = spawnSync('git', ['bisect', runAt(at, test)], { encoding: 'utf8' });
      out = step.stdout;
      if (step.status !== 0) return `the bisect could not finish: \`${out.trim().split('\n').join(' ')}\``;
    }
  } finally {
    git('bisect', 'reset', head);
  }
}

// --- issues -----------------------------------------------------------------

function openIssue(title: string): number | undefined {
  const open: { number: number; title: string }[] = JSON.parse(
    gh('issue', 'list', '--state', 'open', '--limit', '1000', '--json', 'number,title'));
  return open.find(i => i.title === title)?.number;
}
function report(title: string, body: string): void {
  const n = openIssue(title);
  if (n !== undefined) gh('issue', 'edit', String(n), '--body', body);
  else gh('issue', 'create', '--title', title, '--body', body, '--assignee', owner);
  console.log(`\n${title}\n${body}`);
}

// --- the run ----------------------------------------------------------------

const reportFile = path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'suite-report.json');
const suite = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/run-tests.ts',
  '--jobs', String(os.availableParallelism()), '--report', reportFile], { stdio: 'inherit' });
if (!existsSync(reportFile)) throw new Error(`the test runner died without a report (exit ${suite.status}, signal ${suite.signal})`);
const failed: string[] = JSON.parse(readFileSync(reportFile, 'utf8')).failed;
if ((suite.status === 0) !== (failed.length === 0)) {
  throw new Error(`the test runner exited ${suite.status} but reported ${failed.length} failures`);
}

const broken: string[] = [];
for (const test of failed) {
  if (runHere(test) === 'bad') { broken.push(test); continue; }
  report(`Unreliable test: ${test}`, `\`${test}\` failed in the full suite at ${describe(head)} and then ` +
    `passed by itself on the same commit, so no change can be blamed for it. [The run](${runUrl}) has its output.\n\n` +
    'It did not hold back `last-green`.');
}

git('fetch', '--quiet', '--force', 'origin', `+refs/tags/${TAG}*:refs/tags/${TAG}*`);
const hasTag = succeeds('git', ['rev-parse', '--verify', `refs/tags/${TAG}^{commit}`]);
const green = hasTag ? git('rev-parse', `refs/tags/${TAG}^{commit}`) : undefined;
const greenIsBehind = green !== undefined && succeeds('git', ['merge-base', '--is-ancestor', green, head]);

if (broken.length === 0) {
  if (green !== undefined && !greenIsBehind) {
    // An old run started again by hand, or master rewritten. Neither moves the tag back.
    console.log(`\nPassed, but ${TAG} (${describe(green)}) is not behind this commit: leaving it where it is.`);
    process.exit(0);
  }
  git('push', '--quiet', '--force', 'origin', `${head}:refs/tags/${TAG}`);
  console.log(`\n${TAG} is now ${describe(head)}`);
  const n = openIssue(BROKEN_TITLE);
  if (n !== undefined) gh('issue', 'close', String(n), '--comment', `Passing again at ${describe(head)}. [The run](${runUrl})`);
  process.exit(0);
}

console.log(`\nFailing: ${broken.join(', ')}`);
const lines = broken.map(test => `- \`${test}\`: ` + (!greenIsBehind
  ? `there is no \`${TAG}\` behind this commit to compare with`
  : whoBroke(test, green!)));
const body = `At ${describe(head)}:\n\n${lines.join('\n')}\n\n` +
  `[The run](${runUrl}) has the output. Deploys stay at \`${TAG}\`` +
  `${green ? ` (${describe(green)})` : ''} until master passes again; this issue closes itself then.`;
git('-c', 'user.name=Full suite', '-c', 'user.email=actions@github.com',
  'tag', '--force', '--annotate', '--cleanup=whitespace', '--message', body, RED_TAG, head);
git('push', '--quiet', '--force', 'origin', `refs/tags/${RED_TAG}`);
report(BROKEN_TITLE, body);
process.exit(1);
