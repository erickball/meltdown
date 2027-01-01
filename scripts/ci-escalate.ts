/**
 * Tell Erick about a failure on master that no session is fixing.
 *
 *   npx tsx scripts/ci-escalate.ts     run by full-suite.yml after a failing run
 *
 * GitHub emails him when the issue is opened, so it is opened only when he is
 * needed: nobody could be blamed, no session claimed the failure within
 * UNCLAIMED_MINUTES, or one did and master still fails CLAIMED_MINUTES later
 * (sessions get closed). Until then this waits, and ends quietly if master
 * passes. A newer failing run does its own waiting, on the same clocks
 * (Blamed.since), so this one leaves it to that.
 */
import { execFileSync } from 'node:child_process';
import { CLAIMED_MINUTES, GREEN, RED, git, includes, readRefs, readRed, readClaim, type Blamed } from './lib/suite-state';

const UNCLAIMED_MINUTES = Number(process.env.UNCLAIMED_MINUTES ?? 10);
const BROKEN_TITLE = 'Master is failing the full test suite';

if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('ci-escalate.ts writes issues: it runs in GitHub Actions only.');
const gh = (...a: string[]): string => execFileSync('gh', a, { encoding: 'utf8' }).trim();
const head = git('rev-parse', 'HEAD');

/** Why Erick is needed for this one, or undefined while he is not. */
function needed(b: Blamed, refs: Map<string, string>): string | undefined {
  if (!b.commit) return 'no commit to blame, so no session will take it';
  const claim = readClaim(refs, b.commit);
  const minutes = (Date.now() - (claim ? claim.at : b.since)) / 60_000;
  if (claim) {
    return minutes >= CLAIMED_MINUTES
      ? `[a session](${claim.session}) took it ${minutes.toFixed(0)} minutes ago and master still fails` : undefined;
  }
  return minutes >= UNCLAIMED_MINUTES ? 'no session has taken it' : undefined;
}

let mine: string | undefined;
let failures = 0;
for (;;) {
  try {
    const refs = readRefs();
    const green = refs.get(GREEN), red = refs.get(RED);
    if (green && includes(green, head)) { console.log('Master passes again.'); break; }
    if (!red) throw new Error('there is no last-red tag, though the suite just failed');
    mine ??= red;
    if (red !== mine) { console.log('A newer run has failed: leaving it to that one.'); break; }
    const { report, blamed } = readRed(red);
    const why = blamed.map(b => ({ b, reason: needed(b, refs) }));
    if (why.some(w => w.reason)) {
      const body = `${report}\n\n**Who is on it**\n\n` + why.map(({ b, reason }) =>
        `- \`${b.test}\`: ${reason ?? (readClaim(refs, b.commit!) ? `[a session](${readClaim(refs, b.commit!)!.session}) is fixing it` : 'waiting for a session to take it')}`).join('\n') +
        '\n\nTo hand it to a session, open the one linked above or start a new one on this issue.';
      const open: { number: number; title: string }[] = JSON.parse(
        gh('issue', 'list', '--state', 'open', '--limit', '1000', '--json', 'number,title'));
      const existing = open.find(i => i.title === BROKEN_TITLE);
      if (existing) gh('issue', 'edit', String(existing.number), '--body', body);
      else gh('issue', 'create', '--title', BROKEN_TITLE, '--body', body, '--assignee', process.env.GITHUB_REPOSITORY_OWNER!);
      console.log(body);
      break;
    }
    failures = 0;
  } catch (e) {
    if (++failures === 5) throw e;   // a lasting fault fails the job, which GitHub emails about
    console.log(String(e));
  }
  await new Promise(r => setTimeout(r, Number(process.env.POLL_SECONDS ?? 60) * 1000));
}
