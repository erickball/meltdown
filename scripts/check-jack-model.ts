/**
 * Is there a newer Claude Opus than the one Jack runs on?
 *
 *   npx tsx scripts/check-jack-model.ts                 report only
 *   node scripts/check-jack-model.ts --open-issue       also open a GitHub issue
 *
 * .github/workflows/jack-model-watch.yml runs the second form weekly. The
 * newest Opus is read from Anthropic's public models page, so no API key is
 * needed. One issue is opened per new model: an issue that was closed is not
 * opened again, so closing it means "not upgrading to this one".
 *
 * PRETEND_MODEL=claude-opus-5-5 stands in for Jack's model, for testing.
 *
 * Anything unexpected (page moved, table reworded) throws: a check that
 * quietly stopped working would look the same as "no upgrade available".
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const MODELS_PAGE = 'https://platform.claude.com/docs/en/about-claude/models/overview.md';
const SOURCE = 'functions/src/index.ts';

/** claude-opus-5-6 -> [5, 6]; claude-opus-6 -> [6] */
function version(id: string): number[] {
  const m = /^claude-opus-(\d+(?:-\d+)*)$/.exec(id);
  if (!m) throw new Error(`Cannot read a version from model ID "${id}"`);
  return m[1].split('-').map(Number);
}

function isNewer(a: string, b: string): boolean {
  const va = version(a);
  const vb = version(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (va[i] ?? 0) - (vb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

function jackModel(): string {
  const src = readFileSync(new URL(`../${SOURCE}`, import.meta.url), 'utf8');
  const m = /^const MODEL = "([^"]+)";/m.exec(src);
  if (!m) throw new Error(`No 'const MODEL = "..."' line in ${SOURCE}`);
  return m[1];
}

async function newestOpus(): Promise<string> {
  const res = await fetch(MODELS_PAGE);
  if (!res.ok) throw new Error(`${MODELS_PAGE} returned HTTP ${res.status}`);
  const row = (await res.text()).split('\n').find((l) => /^\|\s*Claude API ID\s*\|/.test(l));
  if (!row) throw new Error(`No "Claude API ID" table row on ${MODELS_PAGE}`);
  const ids = [...row.matchAll(/`(claude-opus-[^`]+)`/g)].map((m) => m[1]);
  if (ids.length === 0) throw new Error(`No Opus model in the "Claude API ID" row: ${row}`);
  return ids.reduce((best, id) => (isNewer(id, best) ? id : best));
}

function gh(...args: string[]): string {
  return execFileSync('gh', args, { encoding: 'utf8' });
}

const current = process.env.PRETEND_MODEL || jackModel();
const newest = await newestOpus();
console.log(`Jack runs on ${current}; the newest Opus is ${newest}.`);

if (!isNewer(newest, current)) {
  console.log('No upgrade available.');
} else {
  console.log('UPGRADE AVAILABLE.');
  if (process.argv.includes('--open-issue')) {
    const title = `Jack can be upgraded to ${newest}`;
    const issues: { title: string; url: string }[] = JSON.parse(
      gh('issue', 'list', '--state', 'all', '--limit', '1000', '--json', 'title,url')
    );
    const existing = issues.find((i) => i.title === title);
    if (existing) {
      console.log(`Already reported: ${existing.url}`);
    } else {
      const owner = gh('repo', 'view', '--json', 'owner', '--jq', '.owner.login').trim();
      const body = [
        `Jack runs on \`${current}\`. Anthropic now lists \`${newest}\`.`,
        '',
        `To upgrade: check the [migration guide](https://platform.claude.com/docs/en/about-claude/models/migration-guide), change \`MODEL\` and \`PRICES\` in \`${SOURCE}\`, then run \`npm run deploy\`.`,
        '',
        'Close this issue to skip this version; the next one gets its own issue.',
      ].join('\n');
      console.log('Opened', gh('issue', 'create', '--title', title, '--body', body, '--assignee', owner).trim());
    }
  }
}
