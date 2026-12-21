/**
 * End-to-end check of the live-reload shield (scripts/hmr-shield-client.js):
 * starts a real dev server, loads the page in headless Chrome, edits a file in
 * the module graph, and watches whether the page survives.
 *
 *   1. shield off  -> the edit reloads the page   (proves the edit really does
 *                                                  trigger a full reload)
 *   2. shield on   -> the same edit does not      (the point of the feature)
 *   3. shield off  -> it reloads again            (the hold is not sticky)
 *
 * Not in run-tests.ts: every test there is headless Node, and this one needs a
 * dev server and an installed Chrome. Run it by hand after touching either the
 * shield or the plugin that injects it:
 *
 *   npx tsx scripts/probe-hmr-shield.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createServer, type ViteDevServer } from 'vite';
import puppeteer from 'puppeteer-core';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 5199;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Any module the entry pulls in: the edit has to reach the import graph for the
// server to decide a reload is needed.
const TOUCHED = path.join(root, 'src', 'main.ts');

let server: ViteDevServer | undefined;
const original = fs.readFileSync(TOUCHED, 'utf-8');
let touches = 0;
const failures: string[] = [];

/** Edit the watched file so the server sends whatever it would normally send. */
function touch(): void {
  touches++;
  fs.writeFileSync(TOUCHED, `${original}\n// hmr-shield probe touch ${touches}\n`);
}

try {
  server = await createServer({
    root,
    server: { port: PORT, strictPort: true, open: false },
    logLevel: 'warn',
  });
  await server.listen();

  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  const page = await browser.newPage();
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#hmr-shield', { timeout: 10_000 });
  console.log('shield control is on the page');

  /** Mark the live document, so losing the mark means the page reloaded. */
  const mark = () => page.evaluate(() => { (window as never as Record<string, unknown>).__probeMark = 'alive'; });

  /**
   * Whether the page reloaded within `waitMs`. Reads back the mark; losing the
   * execution context mid-read is itself a navigation, so it counts as one.
   */
  async function reloadedWithin(waitMs: number): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 200));
      try {
        const alive = await page.evaluate(() => (window as never as Record<string, unknown>).__probeMark);
        if (alive !== 'alive') return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  const check = (name: string, pass: boolean, detail: string) => {
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
    if (!pass) failures.push(name);
  };

  // 1. The control: with no hold, an edit must reload. If this fails the rest
  //    of the probe proves nothing - it would be measuring a dev server that
  //    was not watching in the first place.
  await mark();
  touch();
  check('unheld tab reloads on an edit', await reloadedWithin(15_000), '');

  // 2. The feature.
  await page.waitForSelector('#hmr-shield', { timeout: 10_000 });
  await page.evaluate(() => (window as never as { __hmrShield: { hold(): void } }).__hmrShield.hold());
  await mark();
  touch();
  const survived = !(await reloadedWithin(8_000));
  const held = await page.evaluate(() =>
    (window as never as { __hmrShield: { suppressed: number } }).__hmrShield.suppressed).catch(() => 0);
  check('held tab survives an edit', survived, survived ? `${held} reload(s) suppressed` : 'page reloaded');
  check('held tab counts what it suppressed', survived && held >= 1, `suppressed = ${held}`);

  // 3. The hold is per TAB, not per server: a second page open on the same dev
  //    server, with no hold of its own, still reloads on the same edit.
  if (survived) {
    const other = await browser.newPage();
    await other.goto(`http://localhost:${PORT}/`, { waitUntil: 'domcontentloaded' });
    await other.waitForSelector('#hmr-shield', { timeout: 10_000 });
    await other.evaluate(() => { (window as never as Record<string, unknown>).__probeMark = 'alive'; });
    await mark();
    touch();

    let otherReloaded = false;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !otherReloaded) {
      await new Promise(r => setTimeout(r, 200));
      try {
        otherReloaded =
          (await other.evaluate(() => (window as never as Record<string, unknown>).__probeMark)) !== 'alive';
      } catch {
        otherReloaded = true;
      }
    }
    const stillHeld = await page.evaluate(() =>
      (window as never as Record<string, unknown>).__probeMark).catch(() => undefined);

    check('unheld second tab reloads', otherReloaded, '');
    check('held tab keeps running while the other reloads', stillHeld === 'alive', '');
    await other.close();
  }

  // 4. Releasing restores normal behaviour in the same page, with no reload of
  //    its own (the run is still alive at this point).
  if (survived) {
    await page.evaluate(() => (window as never as { __hmrShield: { release(): void } }).__hmrShield.release());
    await mark();
    touch();
    check('released tab reloads again', await reloadedWithin(15_000), '');
  }

  await browser.close();
} finally {
  fs.writeFileSync(TOUCHED, original);
  await server?.close();
}

if (failures.length > 0) {
  throw new Error(`hmr shield probe failed: ${failures.join(', ')}`);
}
console.log('\nhmr shield probe passed');
