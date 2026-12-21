/*
 * Hold off Vite's live reload in ONE tab, so a long simulation run survives
 * while other work edits and merges the tree underneath it. Dev server only:
 * injected into index.html by hmrShield() in vite.config.ts, which applies on
 * serve, so none of this reaches a built bundle.
 *
 * Why the socket is the layer that gets wrapped. Nothing in src/ calls
 * import.meta.hot.accept, so every touched module walks the import chain up to
 * the entry, finds no HMR boundary, and the server sends `full-reload`. The
 * dodge everyone recommends - throwing from a `vite:beforeFullReload` listener
 * - does nothing in Vite 7: the client awaits those listeners with
 * Promise.allSettled and reloads regardless. location.reload is unforgeable,
 * so it cannot be patched either. What is left is the WebSocket the frames
 * arrive on, which is per-tab, which is exactly the granularity wanted: one
 * tab holds its run while every other tab reloads normally.
 *
 * Load order is load-bearing. This is a CLASSIC script and Vite injects its
 * client as <script type="module">, which is deferred by definition. So this
 * always runs first and replaces window.WebSocket before the client opens its
 * connection, wherever in <head> the injected tag lands.
 *
 * What a hold does NOT cover: a dev server RESTART - editing vite.config.ts, or
 * a new dependency getting optimized. That drops the socket, and the client
 * reloads as soon as its reconnect ping succeeds. The reload comes off a
 * `close` event rather than a frame, so no message filter can see it. Stopping
 * the dev server outright is the only hard guarantee (the page keeps running on
 * the modules it already has, and the ping can then never succeed).
 */
(() => {
  if (window.__hmrShield) return;

  /* The subprotocol Vite opens its HMR connection with. Its reconnect pings use
     'vite-ping' instead, and are left alone. */
  const HMR_PROTOCOL = 'vite-hmr';
  const OVERLAY_TAG = 'vite-error-overlay';

  const state = {
    held: false,
    /** Reloads dropped while held - i.e. how far behind the tree this page is. */
    suppressed: 0,
    /** Compile errors dropped while held: the page is stale AND may not build. */
    errors: 0,
  };
  window.__hmrShield = state;

  /** Replaced by mount() once there is a document to draw into. */
  let paint = () => {};

  const closeErrorOverlay = () => {
    document.querySelectorAll(OVERLAY_TAG).forEach((el) => el.close());
  };

  const setHeld = (held) => {
    if (state.held === held) return;
    state.held = held;
    if (held) {
      /* An overlay already on screen is itself a reload trigger: the client
         reloads when it handles an update payload while one is open (the
         isFirstUpdate && hasErrorOverlay branch of client.mjs). Close it, so
         that the only frames reaching the client while held are harmless. */
      closeErrorOverlay();
      console.info('[hmr-shield] holding this tab - live reload will not interrupt it.');
    } else {
      console.info(`[hmr-shield] released; ${state.suppressed} reload(s) were held.`);
    }
    paint();
  };

  state.hold = () => setHeld(true);
  state.release = () => setHeld(false);

  /**
   * The frame to hand to Vite's client, or null to drop it. Only consulted
   * while held.
   */
  const filterFrame = (data) => {
    if (typeof data !== 'string') return data;
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      return data;
    }
    if (payload.type === 'full-reload') {
      state.suppressed++;
      paint();
      return null;
    }
    if (payload.type === 'error') {
      state.errors++;
      paint();
      return null;
    }
    if (payload.type === 'update' && Array.isArray(payload.updates)) {
      /* Style changes never reload the page, so a held tab still tracks CSS
         edits. Anything else would run new module code against a simulation
         that is mid-flight. */
      const safe = payload.updates.filter((u) => u.type === 'css-update');
      if (safe.length === payload.updates.length) return data;
      state.suppressed++;
      paint();
      return safe.length ? JSON.stringify({ ...payload, updates: safe }) : null;
    }
    return data;
  };

  const NativeWebSocket = window.WebSocket;

  const isHmrSocket = (protocols) =>
    protocols === HMR_PROTOCOL ||
    (Array.isArray(protocols) && protocols.includes(HMR_PROTOCOL));

  class ShieldedWebSocket extends NativeWebSocket {
    constructor(url, protocols) {
      super(url, protocols);
      this.__isHmrSocket = isHmrSocket(protocols);
    }

    addEventListener(type, listener, options) {
      if (type !== 'message' || !this.__isHmrSocket || typeof listener !== 'function') {
        super.addEventListener(type, listener, options);
        return;
      }
      super.addEventListener(type, (event) => {
        if (!state.held) {
          listener(event);
          return;
        }
        const kept = filterFrame(event.data);
        if (kept === null) return;
        listener(kept === event.data ? event : new MessageEvent('message', { data: kept }));
      }, options);
    }
  }

  window.WebSocket = ShieldedWebSocket;

  // The control: lower left, clear of the side panels, the status bar and the
  // fluid legend. Bottom centre is taken - renderColorLegend() draws the
  // fluid/gas legend onto the canvas in exactly that spot (centred, ~24px tall,
  // 40px up to clear the status bar), so the pill sat on top of it. Merely
  // shifting left is not enough: the legend is centred and about 750px wide, so
  // its left edge moves with the window, and the pill itself grows rightward
  // once reloads are held. Sitting ABOVE the legend band clears it at every
  // width. The 280px inset is the clearance #legend uses in style.css to stay
  // off the toolbar. Styled inline so the whole feature stays in the two
  // dev-only files.
  const mount = () => {
    const pill = document.createElement('div');
    pill.id = 'hmr-shield';
    pill.title =
      'Hold this tab against the dev server\'s live reload, so a long run is not ' +
      'thrown away when the code changes underneath it. Held, this page keeps ' +
      'simulating on the code it already loaded and falls behind the tree - reload ' +
      'it yourself when the run is done. Only this tab is held; other tabs reload as ' +
      'usual. Style changes still come through. A dev server RESTART (a change to ' +
      'vite.config.ts, or a new dependency) reloads the page anyway: stop the dev ' +
      'server if a run must not be interrupted at all.';
    Object.assign(pill.style, {
      position: 'absolute',
      bottom: '72px',
      left: '280px',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      padding: '5px 10px',
      borderRadius: '6px',
      border: '1px solid #444',
      background: 'rgba(20, 20, 35, 0.95)',
      font: '11px sans-serif',
      color: '#999',
      zIndex: '9999',
    });

    const toggle = document.createElement('button');
    Object.assign(toggle.style, {
      padding: '3px 8px',
      borderRadius: '4px',
      border: '1px solid #555',
      background: '#2a2a4a',
      color: '#ddd',
      font: 'inherit',
      cursor: 'pointer',
    });
    toggle.addEventListener('click', () => setHeld(!state.held));

    const note = document.createElement('span');

    const reload = document.createElement('button');
    reload.textContent = '⟳ Reload now';
    reload.title = 'Reload the page to pick up every change held back. The run in progress is lost.';
    Object.assign(reload.style, {
      padding: '3px 8px',
      borderRadius: '4px',
      border: '1px solid #555',
      background: '#2a2a4a',
      color: '#ddd',
      font: 'inherit',
      cursor: 'pointer',
    });
    reload.addEventListener('click', () => location.reload());

    pill.append(toggle, note, reload);
    document.body.appendChild(pill);

    paint = () => {
      toggle.textContent = state.held ? '🔒 Reload held' : '🔓 Live reload on';
      pill.style.borderColor = state.held ? '#a81' : '#444';
      pill.style.opacity = state.held || state.suppressed ? '1' : '0.55';
      const parts = [];
      if (state.suppressed) {
        parts.push(`${state.suppressed} change${state.suppressed === 1 ? '' : 's'} behind`);
      }
      if (state.errors) {
        parts.push(`${state.errors} build error${state.errors === 1 ? '' : 's'}`);
      }
      note.textContent = parts.join(' · ');
      note.style.color = state.errors ? '#e80' : '#999';
      reload.style.display = state.suppressed ? '' : 'none';
    };
    paint();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
