/**
 * First-party `ours.meme` <-> `ours-extension` Bridge (`src/content-ours-bridge.js`)
 *
 * Injected ONLY on exact official hosts (`https://ours.meme/*`, `https://www.ours.meme/*`, `https://perp.ours.meme/*`)
 * and local dev (`http://localhost:*/*`, `http://127.0.0.1:*/*`) — NEVER on `*.ours.meme` creator tenant subdomains.
 * - Announces extension availability (`document.documentElement.dataset.oursExtension = '1.1.0'`) so the web `/agent`
 *   page can render 1-click "Sync Wallet to Extension" and automatic post-authorization session handoff.
 * - NEVER reads or transmits secrets from the extension back to the page DOM.
 */
(() => {
  const EXT_VERSION = '1.1.0';
  const ALLOWED_MESSAGE_TYPES = new Set([
    'OURS_WEB_PING',
    'OURS_WEB_SYNC_WALLET',
    'OURS_WEB_INIT_EXTENSION_PAIR',
    'OURS_WEB_PAIR_PAYLOAD',
    'OURS_WEB_KILL_SESSION',
  ]);

  function announceReady() {
    try {
      if (document.documentElement) {
        document.documentElement.dataset.oursExtension = EXT_VERSION;
      }
      window.postMessage(
        {
          source: 'ours-extension',
          type: 'OURS_EXTENSION_READY',
          version: EXT_VERSION,
        },
        window.location.origin,
      );
    } catch {
      // ignore on restricted documents
    }
  }

  announceReady();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', announceReady, { once: true });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.source !== 'ours-web') return;
    if (!ALLOWED_MESSAGE_TYPES.has(data.type)) return;

    const reqId = typeof data.requestId === 'string' ? data.requestId.slice(0, 64) : null;

    if (data.type === 'OURS_WEB_PING') {
      window.postMessage(
        {
          source: 'ours-extension',
          type: 'OURS_EXTENSION_READY',
          version: EXT_VERSION,
          requestId: reqId,
        },
        window.location.origin,
      );
      return;
    }

    chrome.runtime.sendMessage(
      {
        type: data.type,
        payload: data.payload || null,
      },
      (res) => {
        const err = chrome.runtime.lastError;
        window.postMessage(
          {
            source: 'ours-extension',
            type: `${data.type}_ACK`,
            requestId: reqId,
            ok: Boolean(!err && res?.ok),
            result: err ? null : res || null,
            error: err ? err.message : res?.error || null,
          },
          window.location.origin,
        );
      },
    );
  });
})();
