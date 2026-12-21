/**
 * Headless screenshots of a preset in both views (2.5D and the 2D grid),
 * for eyeballing rendering changes.
 *
 *   BROWSER=none npx vite --port 3027 --strictPort      (in another shell)
 *   npx tsx scripts/shot-views.ts [port] [preset label ...]
 *
 * Needs puppeteer-core, which is a devDependency - a plain npm install has it -
 * and the installed Chrome. PNGs go to SHOT_OUT (default: the cwd).
 */
import { createRequire } from 'module';
import { writeFileSync } from 'fs';
import { join } from 'path';

const require = createRequire(join(process.cwd(), 'package.json'));
const puppeteer = require('puppeteer-core');

const port = process.argv[2] || '3027';
const presets = process.argv.slice(3).length ? process.argv.slice(3) : ['Xe-100', 'PWR'];
const outDir = process.env.SHOT_OUT || process.cwd();
const zoom = parseFloat(process.env.SHOT_ZOOM || '1');
/** Component id to crop round (SHOT_FOCUS), device pixel ratio (SHOT_DPR), and SHOT_SIM=1 to run the plant first. */
const focus = process.env.SHOT_FOCUS || '';
/** Smallest focused crop, CSS px. A focused shot scales with the component, which
 *  for something small (a valve, a panel) is a crop too small to see - this is the
 *  floor, and it is what shows the neighbourhood the component sits in. */
const focusMin = parseFloat(process.env.SHOT_FOCUS_MIN || '700');
const dpr = parseFloat(process.env.SHOT_DPR || '1');
const sim = process.env.SHOT_SIM === '1';
/** How long to let the plant run before the shot, and how fast - for shooting a
 *  transient (a scenario's break, a spill) rather than the steady state.
 *  SHOT_SIM_WALL is wall-clock seconds; SHOT_SIM_SPEED the requested multiple
 *  of real time (auto-slowdown may still hold the achieved speed below it). */
const simWallMs = parseFloat(process.env.SHOT_SIM_WALL || '3') * 1000;
const simSpeed = parseFloat(process.env.SHOT_SIM_SPEED || '0');

async function main() {
  const browser = await puppeteer.launch({
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--window-size=1600,1000'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: dpr });
  await page.evaluateOnNewDocument('window.__name = (f) => f;');
  page.on('pageerror', (e: Error) => console.log('PAGE ERROR', e.message));
  page.on('console', (m: any) => { const t = m.text(); if (/error|Error/.test(t)) console.log('CONSOLE', t.slice(0, 300)); });

  for (const label of presets) {
    // ?title asks for the CAREER/SANDBOX screen. This clone boots straight
    // into sandbox without it, and then there is no SANDBOX button to wait for.
    await page.goto(`http://localhost:${port}/?title`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.gm-title-sandbox');
    await page.evaluate(() => (document.querySelector('.gm-title-sandbox') as HTMLElement).click());
    await page.waitForSelector('#open-save-load-btn');
    await page.evaluate(() => (document.querySelector('#open-save-load-btn') as HTMLElement).click());
    await page.waitForSelector('#dialog-preset-grid');
    const found = await page.evaluate((l: string) => {
      const btn = Array.from(document.querySelectorAll('#dialog-preset-grid button')).find(b => b.textContent === l) as HTMLElement | undefined;
      if (!btn) return Array.from(document.querySelectorAll('#dialog-preset-grid button')).map(b => b.textContent).join(' | ');
      btn.click();
      return '';
    }, label);
    if (found) { console.log(`preset ${label} not found; have: ${found}`); continue; }
    await new Promise(r => setTimeout(r, 1500));
    const slug = label.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    if (sim) {
      await page.evaluate(() => (document.querySelector('#mode-simulation') as HTMLElement).click());
      // Simulation mode starts paused, so a shot of a transient has to let it go
      await page.evaluate(() => {
        const b = document.querySelector('#pause-btn') as HTMLElement | null;
        if (b && /resume/i.test(b.textContent ?? '')) b.click();
      });
      if (simSpeed > 0) {
        await page.evaluate((s: number) => (window as any).__meltdownDebug.gameLoop.setSimSpeed(s), simSpeed);
      }
      await new Promise(r => setTimeout(r, simWallMs));
      const reached = await page.evaluate(() => {
        const d = (window as any).__meltdownDebug;
        return { t: d.plantCanvas.simState?.time ?? 0, speed: d.gameLoop?.getSimSpeed?.() ?? 0 };
      });
      console.log(`ran to t=${reached.t.toFixed(0)} s (achieved ${reached.speed.toFixed(0)}x)`);
    }

    for (const mode of ['perspective', 'grid']) {
      const box = await page.evaluate((m: string, z: number, id: string) => {
        (document.querySelector(`#view-mode-${m}`) as HTMLElement).click();
        const pc = (window as any).__meltdownDebug.plantCanvas;
        pc.centerOnPlant();
        if (z !== 1) pc.setIsoZoom(z);
        if (!id) return null;
        const comp = pc.plantState.components.get(id);
        const b = comp && pc.getComponentScreenBounds(comp);
        return b ? { x: b.topCenter.x, y: b.topCenter.y, w: b.width ?? 100, h: b.height ?? 100 } : null;
      }, mode, zoom, focus);
      await new Promise(r => setTimeout(r, 800));
      // A focused shot crops round the component (with its neighbourhood),
      // never smaller than focusMin, and kept inside the 1600x1000 viewport
      const clip = box ? (() => {
        const w = Math.min(1600, Math.max(focusMin, box.w * 3));
        const h = Math.min(1000, Math.max(focusMin * 1000 / 1600, box.h * 2.2));
        return {
          x: Math.max(0, Math.min(1600 - w, box.x - w / 2)),
          y: Math.max(0, Math.min(1000 - h, box.y - h / 2)),
          width: w, height: h,
        };
      })() : undefined;
      if (mode === 'perspective') {
        // Render-only cost of the 2.5D frame, averaged over a few frames
        const perf = await page.evaluate(async () => {
          const pc = (window as any).__meltdownDebug.plantCanvas;
          let total = 0; const sections: Record<string, number> = {};
          for (let i = 0; i < 20; i++) {
            await new Promise<void>(r => requestAnimationFrame(() => r()));
            total += pc.lastFrameMs;
            for (const [k, v] of Object.entries(pc.frameProfile as Record<string, number>)) sections[k] = (sections[k] ?? 0) + v;
          }
          for (const k of Object.keys(sections)) sections[k] = +(sections[k] / 20).toFixed(2);
          return { frameMs: +(total / 20).toFixed(2), sections };
        });
        console.log('2.5D frame', JSON.stringify(perf));
      }
      const png = await page.screenshot({ type: 'png', clip });
      const file = join(outDir, `shot-${slug}-${mode}${focus ? '-' + focus : ''}${sim ? '-sim' : ''}.png`);
      writeFileSync(file, png);
      console.log('wrote', file);
    }
  }
  await browser.close();
}

main().catch(e => { console.error(e); process.exit(1); });
