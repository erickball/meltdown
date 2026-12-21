import { defineConfig, type Plugin } from 'vite';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import * as path from 'path';
import { writeLocalCar, type LocalCarPayload } from './scripts/car-local';

// The git commit of the build, stamped into bug reports so a reproduction
// can check out the exact physics that produced them. Missing git (a bare
// export of the tree) is reported as 'unknown' rather than failing the build.
function buildCommit(): string {
  try {
    const sha = execSync('git rev-parse --short=12 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim();
    const dirty = execSync('git status --porcelain --untracked-files=no', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim().length > 0;
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return 'unknown';
  }
}

/**
 * Catch bug reports filed from the dev server and write them to `cars/`.
 *
 * The app posts the whole report here instead of to the cloud function when
 * it is served by `npm run dev` (see fileCarReport in jack-tools-exec.ts);
 * scripts/car-local.ts writes the same directory layout `car.ts fetch` does,
 * so repro-car.ts and the Import button read it unchanged. Dev only - a
 * deployed build has no dev server and keeps filing to Firestore.
 */
const CAR_SINK_ROUTE = '/__car-local';

function localCarSink(): Plugin {
  return {
    name: 'local-car-sink',
    apply: 'serve',
    configureServer(server) {
      const carsRoot = path.resolve(server.config.root, 'cars');
      server.middlewares.use(CAR_SINK_ROUTE, (req, res, next) => {
        if (req.method !== 'POST') return next();
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const reply = (code: number, body: Record<string, unknown>) => {
            res.statusCode = code;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(body));
          };
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as LocalCarPayload;
            const { dir, files } = writeLocalCar(carsRoot, payload);
            const rel = path.relative(server.config.root, dir).replace(/\\/g, '/');
            server.config.logger.info(
              `[car] bug report saved to ${rel}/ (${files.join(', ')})`, { timestamp: true });
            reply(200, { ok: true, dir: rel, files });
          } catch (e) {
            // The report is the only record of a crash the user has just
            // seen; say why it could not be kept rather than swallowing it.
            const message = e instanceof Error ? e.message : String(e);
            server.config.logger.error(`[car] could not save the bug report: ${message}`, { timestamp: true });
            reply(500, { ok: false, error: message });
          }
        });
      });
    },
  };
}

/**
 * Let one tab hold off live reload while a long run is in progress.
 *
 * All of the mechanism is in scripts/hmr-shield-client.js, which explains why
 * it has to wrap the HMR WebSocket rather than listen for the reload. This
 * plugin only puts it on the page, and only when serving: a built bundle has no
 * dev server and nothing to shield from. The file is read per request, so
 * editing the shield takes effect on the next page load.
 */
function hmrShield(): Plugin {
  let root = process.cwd();
  return {
    name: 'hmr-shield',
    apply: 'serve',
    configResolved(config) {
      root = config.root;
    },
    transformIndexHtml() {
      return [{
        tag: 'script',
        // No type=module, deliberately: module scripts are deferred, so a
        // classic one runs before Vite's client and still gets to wrap the
        // WebSocket the client is about to open.
        attrs: { 'data-hmr-shield': '' },
        children: readFileSync(path.resolve(root, 'scripts/hmr-shield-client.js'), 'utf-8'),
        injectTo: 'head-prepend',
      }];
    },
  };
}

export default defineConfig(({ command }) => ({
  base: './', // Use relative paths for SharePoint compatibility
  plugins: [localCarSink(), hmrShield()],
  define: {
    __BUILD_COMMIT__: JSON.stringify(buildCommit()),
    // Where a bug report goes. Only the dev server has somewhere on disk to
    // put one, so a built bundle gets null and files to Firestore as before.
    __CAR_LOCAL_SINK__: JSON.stringify(command === 'serve' ? CAR_SINK_ROUTE : null),
  },
  // three is reached ONLY through the dynamic import in scene3d/controller.ts,
  // so Vite does not see it when it scans the entry graph at startup: the first
  // click on the 3D view is what discovers it. Discovering a dependency at
  // runtime makes the optimizer re-bundle and reload the page, and the import
  // that triggered it dies with "Failed to fetch dynamically imported module" -
  // the 3D view refusing to start, with nothing wrong with the 3D view. Naming
  // the deps here gets them pre-bundled at startup instead, so the first click
  // finds them ready.
  optimizeDeps: {
    include: [
      'three',
      'three/examples/jsm/controls/OrbitControls.js',
      'three/examples/jsm/utils/BufferGeometryUtils.js',
    ],
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    target: 'esnext', // Support top-level await
    // Generate a single JS file for simpler deployment
    rollupOptions: {
      output: {
        manualChunks: undefined,
      },
    },
  },
  server: {
    port: 3000,
    open: true,
  },
}));
