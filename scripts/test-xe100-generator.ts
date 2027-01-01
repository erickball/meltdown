/**
 * The Xe-100 presets, and the BWR/4's, are their generators' output, exactly.
 *
 * scripts/gen-xe100.ts writes all five Xe-100 files, scripts/gen-bwr4-mk2.ts its one. An edit made straight to the
 * JSON works until somebody next runs the generator, which then undoes it
 * without a word: that is how the buildings' ratings and the chute scenario's
 * steam generator isolation came to exist in the presets only. So this runs
 * each generator into a scratch directory and compares.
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

let failed = 0;
for (const [generator, presets] of [['gen-xe100.ts', /^xe100.*\.json$/], ['gen-bwr4-mk2.ts', /^bwr4-mk2\.json$/]] as const) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-preset-'));
  let wrong = 0;
  try {
    execFileSync(process.execPath, ['--import', 'tsx', path.join(HERE, generator), outDir], { stdio: 'pipe' });

    const written = fs.readdirSync(outDir).sort();
    const shipped = fs.readdirSync(PRESETS).filter(f => presets.test(f)).sort();
    for (const file of new Set([...written, ...shipped])) {
      if (!written.includes(file) || !shipped.includes(file)) {
        wrong++;
        console.log(`FAIL ${file}: ${written.includes(file) ? 'generated but not in src/presets' : 'in src/presets but the generator does not write it'}`);
        continue;
      }
      const read = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const diff = differences(read(PRESETS), read(outDir));
      if (diff.length) {
        wrong++;
        console.log(`FAIL ${file}: ${diff.length} difference(s) from the generator`);
        for (const d of diff.slice(0, 20)) console.log(`     ${d}`);
      } else {
        console.log(`ok   ${file} is what the generator writes`);
      }
    }
  } finally {
    fs.rmSync(outDir, { recursive: true });
  }
  if (wrong) console.log(`\nMake the change in scripts/${generator} and run it: npx tsx scripts/${generator}`);
  failed += wrong;
}
if (failed) process.exit(1);
