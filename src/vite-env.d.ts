/// <reference types="vite/client" />

/**
 * Git commit of the running build, injected by vite.config.ts `define`.
 * Undefined outside a vite build (tsx scripts, tests) - read it through
 * `typeof __BUILD_COMMIT__ === 'string'`.
 */
declare const __BUILD_COMMIT__: string | undefined;

/**
 * URL of the dev server's bug-report sink (vite.config.ts `localCarSink`),
 * or null in a built bundle, where there is no dev server to write files.
 * Undefined outside a vite build, like `__BUILD_COMMIT__`.
 */
declare const __CAR_LOCAL_SINK__: string | null | undefined;
