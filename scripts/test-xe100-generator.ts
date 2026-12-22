/**
 * The Xe-100 presets are the generator's output, exactly.
 *
 * scripts/gen-xe100.ts writes all five files. An edit made straight to the
 * JSON works until somebody next runs the generator, which then undoes it
 * without a word: that is how the buildings' ratings and the chute scenario's
 * steam generator isolation came to exist in the presets only. So this runs
 * the generator into a scratch directory and compares.
 *
 * Usage: npx tsx scripts/test-xe100-generator.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRESETS = path.join(HERE, '..', 'src', 'presets');

/** Every path at which two JSON values differ. */
function differences(a: unknown, b: unknown, at = ''): string[] {
  if (Object.is(a, b)) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const A = a as Record<string, unknown>, B = b as Record<string, unknown>;
    return [...new Set([...Object.keys(A), ...Object.keys(B)])]
      .flatMap(k => differences(A[k], B[k], `${at}/${k}`));
  }
  return [`${at}: preset ${JSON.stringify(a)}, generator ${JSON.stringify(b)}`];
}

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-xe100-'));
let failed = 0;
try {
  execFileSync(process.execPath, ['--import', 'tsx', path.join(HERE, 'gen-xe100.ts'), outDir], { stdio: 'pipe' });

  const written = fs.readdirSync(outDir).sort();
  const shipped = fs.readdirSync(PRESETS).filter(f => /^xe100.*\.json$/.test(f)).sort();
  for (const file of new Set([...written, ...shipped])) {
    if (!written.includes(file) || !shipped.includes(file)) {
      failed++;
      console.log(`FAIL ${file}: ${written.includes(file) ? 'generated but not in src/presets' : 'in src/presets but the generator does not write it'}`);
      continue;
    }
    const read = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const diff = differences(read(PRESETS), read(outDir));
    if (diff.length) {
      failed++;
      console.log(`FAIL ${file}: ${diff.length} difference(s) from the generator`);
      for (const d of diff.slice(0, 20)) console.log(`     ${d}`);
    } else {
      console.log(`ok   ${file} is what the generator writes`);
    }
  }
} finally {
  fs.rmSync(outDir, { recursive: true });
}
if (failed) {
  console.log('\nMake the change in scripts/gen-xe100.ts and run it: npx tsx scripts/gen-xe100.ts');
  process.exit(1);
}
