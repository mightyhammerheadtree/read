# Amalgam

Static browser-based manga reader. No Node server is required. It can be deployed from the repository root to GitHub Pages (Settings → Pages → Deploy from a branch → `main`/root) or served locally with any static file server.

## Network behavior and limits

Automatic requests try browser fetch first, then Pulsar and Wisp. A browser CORS failure moves to the tunnel transports, and HTTP 403/407/408/429/5xx responses now trigger failover instead of being accepted as successful JSON or image responses. Successful transports remain sticky per origin. Tunnel requests have timeouts and follow redirects.

Pulsar follows the client protocol used by [abndnce/0k](https://github.com/abndnce/0k): one WebRTC DataChannel per TCP destination, with libcurl.js doing the inner TLS/HTTP. Wisp uses libcurl.js's Wisp transport. You can configure the public Pulsar host and Wisp URL in Settings. The connection still depends on the selected relay and your network allowing its WebRTC or WebSocket traffic; no static frontend can guarantee upstream uptime or bypass a site-level block. MangaUpdates may be unavailable from browser direct mode because its API does not allow browser CORS.

## MangaTown

MangaTown is included as a source. Chapter URLs carry their page number (for example `/c015/4.html`); the reader loads the requested chapter-page document and extracts its image.

## Files

The GitHub Pages site is at the repository root. `vendor/libcurl.mjs` and `vendor/libcurl.wasm` are locally bundled for tunnel transports. The original Node server remains under `amalgam/` for users who want its legacy server features, but is not needed or used by the hosted page.
