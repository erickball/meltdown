/**
 * One-shot visual check that the live-reload shield pill clears the fluid
 * legend. Starts a dev server, loads the page in headless Chrome, and compares
 * the pill's box against the legend band that renderColorLegend() draws on the
 * canvas (which has no DOM box of its own, so its geometry is recomputed here
 * from the same constants). Writes a screenshot of the lower-left corner.
 *
 *   npx tsx scripts/probe-hmr-shield-placement.ts
 */
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createServer, type ViteDevServer } from 'vite';
import puppeteer from 'puppeteer-core';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 5198;

/* Mirrors renderColorLegend() in src/render/colors.ts. */
const LEGEND_HEIGHT = 24;
const STATUS_BAR_HEIGHT = 40;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server: ViteDevServer | undefined;

try {
  server = await createServer({
    root,
    server: { port: PORT, strictPort: true, open: false },
    logLevel: 'warn',
  });
  await server.listen();

  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#hmr-shield', { timeout: 10_000 });

  /* No inner named function here: tsx compiles the body with esbuild, which
     wraps any function declaration in its own __name helper, and that helper
     does not exist in the page. */
  const boxes = await page.evaluate(`(() => {
    const pill = document.querySelector('#hmr-shield');
    const toolbar = document.querySelector('#toolbar');
    return {
      pill: pill && pill.getBoundingClientRect().toJSON(),
      toolbar: toolbar && toolbar.getBoundingClientRect().toJSON(),
      h: window.innerHeight,
    };
  })()`) as { pill: Record<string, number> | null; toolbar: Record<string, number> | null; h: number };

  if (!boxes.pill) throw new Error('no pill on the page');
  const { pill, toolbar, h } = boxes;

  /* The legend band: full width of the viewport is irrelevant vertically, and
     horizontally it is centred, so the vertical test is the one that holds at
     every window width. */
  const legendTop = h - LEGEND_HEIGHT - STATUS_BAR_HEIGHT;
  const legendBottom = h - STATUS_BAR_HEIGHT;

  const clearsLegend = pill.bottom <= legendTop;
  const clearsToolbar = !toolbar || pill.left >= toolbar.right;

  console.log(`pill      x ${pill.left.toFixed(0)}..${pill.right.toFixed(0)}  y ${pill.top.toFixed(0)}..${pill.bottom.toFixed(0)}`);
  console.log(`legend band                 y ${legendTop}..${legendBottom}`);
  if (toolbar) console.log(`toolbar   x ${toolbar.left.toFixed(0)}..${toolbar.right.toFixed(0)}  y ${toolbar.top.toFixed(0)}..${toolbar.bottom.toFixed(0)}`);
  console.log(`clears legend:  ${clearsLegend ? 'yes' : 'NO'}`);
  console.log(`clears toolbar: ${clearsToolbar ? 'yes' : 'NO'}`);

  await page.screenshot({
    path: 'hmr-shield-placement.png',
    clip: { x: 0, y: h - 240, width: 900, height: 240 },
  });
  console.log('wrote hmr-shield-placement.png');

  await browser.close();
  if (!clearsLegend || !clearsToolbar) process.exitCode = 1;
} finally {
  await server?.close();
}
