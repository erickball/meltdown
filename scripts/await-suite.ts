/**
 * Wait for the full suite to have run on a commit that landed on master, say
 * how it went, and take on what this session broke.
 *
 *   npx tsx scripts/await-suite.ts <commit> --session <this session's link>
 *   npx tsx scripts/await-suite.ts --claim <blamed commit> --session <link>
 *
 * The first is for a session to start in the BACKGROUND once it has landed: it
 * wakes the session when it exits. If a commit this session wrote broke
 * something, it is claimed (lib/suite-state.ts) before this exits, so exactly
 * one session is told to fix it and Erick is not emailed.
 *   0: nothing to do. 1: this session has something to fix.
 *   2: no answer in the time given (--minutes, default 110).
 *
 * The second takes on a failure this session did not write: one it was handed,
 * or a merge it made without a link. 1: it is yours, fix it. 0: it is taken.
 *
 * It asks origin's refs only, so it needs no GitHub login, and changes nothing
 * in the checkout it runs from. Runs are not one per commit: the answer comes
 * from the first that INCLUDES this one.
 */
import { GREEN, RED, git, includes, readRefs, readRed, claim, isSession } from './lib/suite-state';

const options = new Map<string, string>();
const words: string[] = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith('--')) options.set(a.slice(2), process.argv[++i] ?? ''); else words.push(a);
}
const session = options.get('session') ?? '';
const minutes = Number(options.get('minutes') ?? 110);
const named = options.get('claim') ?? words[0];
if (!named || !isSession(session) || !(minutes > 0)) {
  console.error('Usage: npx tsx scripts/await-suite.ts <commit> --session <the link this session puts in its commits>\n' +
    '       npx tsx scripts/await-suite.ts --claim <blamed commit> --session <link>');
  process.exit(2);
}
const commit = git('rev-parse', '--verify', `${named}^{commit}`);
const short = (c: string): string => c.slice(0, 12);

/** Claim it, and say whose it is. */
function take(c: string): boolean {
  const { session: holder } = claim(c, session);
  console.log(holder === session
    ? `YOURS: ${short(c)} is claimed for this session. Fix what it broke and land the fix.`
    : `TAKEN: ${holder} is already fixing ${short(c)}. Leave it.`);
  return holder === session;
}

if (options.has('claim')) process.exit(take(commit) ? 1 : 0);

function answer(): number | undefined {
  const refs = readRefs();
  const green = refs.get(GREEN), red = refs.get(RED);
  if (green && includes(green, commit)) {
    console.log(`The full suite passed with ${short(commit)} in it.`);
    return 0;
  }
  if (!red || !includes(red, commit)) return undefined;
  const { report, blamed } = readRed(red);
  const ours = [...new Set(blamed.filter(b => b.session === session).map(b => b.commit!))];
  console.log(`Master is failing the full suite, with ${short(commit)} in it.\n\n${report}\n`);
  const mine = ours.filter(take);
  if (mine.length > 0) return 1;
  for (const c of new Set(blamed.filter(b => b.commit && !b.session).map(b => b.commit!))) {
    console.log(`${short(c)} does not say which session made it. If this one did, claim it (--claim ${short(c)}) and fix it.`);
  }
  if (ours.length === 0) console.log('NOT YOURS: no commit named is linked to this session. There is nothing for you to do.');
  return 0;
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
    console.log(`No full suite run has finished with ${short(commit)} in it after ${minutes} minutes. ` +
      'Look at GitHub, Actions, Full suite. (Has the commit been pushed to master?)');
    process.exit(2);
  }
  await new Promise(r => setTimeout(r, 30_000));
}
