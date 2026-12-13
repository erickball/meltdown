/**
 * Bug reports filed from a locally-served build, written straight to disk.
 *
 * A report filed from the deployed app travels to Firestore and comes back
 * with `scripts/car.ts fetch` (gcloud token and all). None of that is any use
 * while the dev server is the thing being debugged: the plant, the state and
 * the history are already on this machine, and the round trip through the
 * cloud only adds an auth step between a crash and the bundle that reproduces
 * it. So when the page is served by `npm run dev`, the report is POSTed to the
 * dev server instead (see the local-car-sink plugin in vite.config.ts) and
 * lands here.
 *
 * The layout is deliberately the same one `car.ts fetch` writes, so everything
 * downstream - `repro-car.ts <dir>`, the app's Import button - works on a
 * locally-saved report unchanged:
 *
 *   cars/local-<date>-<time>-<title-slug>/
 *     report.json   title, description, severity, context, bundle metadata
 *     bundle.gz     the reproduction bundle (gzip; see jack-car-bundle.ts)
 *     design.json   plant + sim state in the app's save format
 *
 * Nothing in here imports the simulation: the browser has already packed the
 * bundle and serialized the design, so this side only decodes base64 and
 * writes bytes. That keeps it cheap enough for vite.config.ts to import
 * directly, and keeps the sink working even when the app code does not build.
 */

import * as fs from 'fs';
import * as path from 'path';

/** What the browser POSTs to the sink (see fileCarReport in jack-tools-exec.ts). */
export interface LocalCarPayload {
  title: string;
  description: string;
  severity?: unknown;
  component?: string;
  context?: Record<string, unknown>;
  /** The reproduction bundle as built for sending, or null when there is none. */
  bundle?: { encoding: string; summary: unknown; data: string } | null;
  /** The plant + sim state in the app's save format, as JSON text. */
  design?: string | null;
  /** Why no bundle could be built, when one was expected. */
  attachmentError?: string | null;
}

export interface LocalCarResult {
  /** Directory the report was written to, relative to the project root. */
  dir: string;
  /** File names written inside it. */
  files: string[];
}

/**
 * `local-20261213-142233-simulation-error`: sorts chronologically, and says
 * what the report is about without having to open it.
 */
export function localCarDirName(title: string, createdAt: Date): string {
  const p = (n: number, width = 2) => String(n).padStart(width, '0');
  const stamp =
    `${createdAt.getFullYear()}${p(createdAt.getMonth() + 1)}${p(createdAt.getDate())}-` +
    `${p(createdAt.getHours())}${p(createdAt.getMinutes())}${p(createdAt.getSeconds())}`;
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `local-${stamp}${slug ? `-${slug}` : ''}`;
}

/**
 * Write one report under `carsRoot`, in its own directory.
 *
 * Two reports filed in the same second (or one title slugging to the same
 * name) get `-2`, `-3`, ... rather than overwriting each other: a report is
 * evidence, and the second copy of a crash is often the informative one.
 */
export function writeLocalCar(
  carsRoot: string,
  payload: LocalCarPayload,
  createdAt: Date = new Date(),
): LocalCarResult {
  // Both checks come before the directory exists, so a report that cannot be
  // written does not leave half of one behind.
  if (!payload.title || !payload.description) {
    throw new Error('[car-local] A report needs a title and a description');
  }
  if (payload.bundle && payload.bundle.encoding !== 'gzip+base64') {
    throw new Error(`[car-local] Bundle encoding '${payload.bundle.encoding}' is not gzip+base64`);
  }
  const base = localCarDirName(payload.title, createdAt);
  let dir = path.join(carsRoot, base);
  for (let n = 2; fs.existsSync(dir); n++) dir = path.join(carsRoot, `${base}-${n}`);
  fs.mkdirSync(dir, { recursive: true });

  const files: string[] = [];
  const write = (name: string, data: string | Uint8Array) => {
    fs.writeFileSync(path.join(dir, name), data);
    files.push(name);
  };

  // report.json holds everything except the two blobs, which get their own
  // files - including the bundle's summary, so the report says what the
  // bundle contains even if the bundle itself is missing.
  write('report.json', JSON.stringify({
    filed: createdAt.toISOString(),
    filedFrom: 'local dev server',
    title: payload.title,
    description: payload.description,
    severity: payload.severity ?? null,
    component: payload.component ?? null,
    context: payload.context ?? null,
    bundle: payload.bundle
      ? { encoding: payload.bundle.encoding, chars: payload.bundle.data.length, summary: payload.bundle.summary }
      : null,
    attachmentError: payload.attachmentError ?? null,
  }, null, 2) + '\n');

  if (payload.bundle) {
    // Written as the gzip bytes themselves, which is what repro-car.ts reads.
    write('bundle.gz', new Uint8Array(Buffer.from(payload.bundle.data, 'base64')));
  }
  if (payload.design) write('design.json', payload.design);

  return { dir, files };
}
