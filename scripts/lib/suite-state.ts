/**
 * What GitHub's full suite runs and the sessions tell each other, all of it in
 * refs on origin (so nobody needs a GitHub login to read or write it):
 *
 *  - tag `last-green`: the newest commit on master the full suite passed.
 *  - tag `last-red`: the newest one it failed. Its message is the report, and
 *    ends with the same thing as data (Blamed).
 *  - branch `claims/<commit>`: a session is fixing what that commit broke. The
 *    branch is one commit, whose message says which session and whose date says
 *    since when. A second session's push is refused: one failure, one session.
 *    (A branch, not a tag: cloud sessions may not push tags.)
 *
 * Written by ci-master.ts (tags) and await-suite.ts (claims), read by those and
 * by ci-escalate.ts, which tells Erick about a failure nobody is fixing.
 */
import { execFileSync, spawnSync } from 'node:child_process';

export const GREEN = 'refs/tags/last-green';
export const RED = 'refs/tags/last-red';
const CLAIMS = 'refs/heads/claims/';
/** How long a claim stands with master still failing. After that Erick hears of it, and
 *  another session may take it over: the one that made it may be gone. */
export const CLAIMED_MINUTES = Number(process.env.CLAIMED_MINUTES ?? 120);

export interface Blamed {
  test: string;
  /** What is known about it, in Markdown. */
  finding: string;
  /** The commit that broke it, if one could be found. */
  commit?: string;
  /** The Claude session that wrote that commit, if it says. */
  session?: string;
  /** ms - when this commit was first blamed for this test. */
  since: number;
}
export interface Claim { session: string; at: number }

export const git = (...a: string[]): string =>
  execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export const claimRef = (commit: string): string => CLAIMS + commit.slice(0, 12);

export function isSession(url: string): boolean { return /^https:\/\/claude\.ai\/[\w/-]+$/.test(url); }
export function sessionOf(commit: string): string | undefined {
  return git('log', '-1', '--format=%(trailers:key=Claude-Session,valueonly)', commit).split('\n').find(isSession);
}

/** origin's refs of the kinds above, by name, with their objects fetched. Moves no ref here. */
export function readRefs(): Map<string, string> {
  const refs = new Map(git('ls-remote', 'origin', GREEN, RED, `${CLAIMS}*`).split('\n').filter(Boolean)
    .map(l => l.split(/\s+/)).map(([id, ref]) => [ref, id]));
  if (refs.size > 0) git('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ...refs.keys());
  return refs;
}

export function includes(ref: string, commit: string): boolean {
  const r = spawnSync('git', ['merge-base', '--is-ancestor', commit, `${ref}^{commit}`], { encoding: 'utf8' });
  if (r.status !== 0 && r.status !== 1) throw new Error(r.stderr);
  return r.status === 0;
}

const DATA = '\n\nblamed: ';
export const redMessage = (report: string, blamed: Blamed[]): string => report + DATA + JSON.stringify(blamed);
export function readRed(tagObject: string): { report: string; blamed: Blamed[] } {
  const text = git('cat-file', 'tag', tagObject);
  const from = text.indexOf('\n\n') + 2, data = text.lastIndexOf(DATA);
  if (data < from) throw new Error('the last-red tag does not end with its data');
  return { report: text.slice(from, data), blamed: JSON.parse(text.slice(data + DATA.length)) };
}

export function readClaim(refs: Map<string, string>, commit: string): Claim | undefined {
  const id = refs.get(claimRef(commit));
  if (!id) return undefined;
  return { session: sessionOf(id) ?? 'an unnamed session', at: 1000 * Number(git('log', '-1', '--format=%ct', id)) };
}

/** Claim a failure. Returns whose it is afterwards: a claim stands until it is
 *  CLAIMED_MINUTES old. The new one is built on whatever was there, so of two
 *  pushed at once origin takes only the first. */
export function claim(commit: string, session: string): Claim {
  const refs = readRefs(), held = readClaim(refs, commit);
  if (held && (held.session === session || Date.now() - held.at < CLAIMED_MINUTES * 60_000)) return held;
  const made = git('-c', 'user.name=Claude', '-c', 'user.email=noreply@anthropic.com', 'commit-tree', `${commit}^{tree}`,
    '-p', refs.get(claimRef(commit)) ?? commit, '-m', `Fixing what ${commit.slice(0, 12)} broke`, '-m', `Claude-Session: ${session}`);
  const push = spawnSync('git', ['push', 'origin', `${made}:${claimRef(commit)}`], { encoding: 'utf8' });
  // Refused because it is taken, or failed: what origin has now says which.
  const stands = readClaim(readRefs(), commit);
  if (!stands) throw new Error(`could not push ${claimRef(commit)}: ${push.stderr}`);
  return stands;
}
