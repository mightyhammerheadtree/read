# Amalgam

Static browser-based manga reader. No Node server is required. It can be deployed from the repository root to GitHub Pages (Settings → Pages → Deploy from a branch → `main`/root) or served locally with any static file server.

## Network limitations

The browser's direct mode is limited by each source's CORS policy. MangaDex may reject requests (403), and arbitrary manga sites may block browser-origin requests. Pulsar/WISP provide tunnel alternatives when their public relay and browser network are reachable; they cannot guarantee access when a relay is offline or a site blocks the relay IP. MangaUpdates currently does not permit browser-origin requests, so its metadata result can be absent. These restrictions cannot be fixed solely by a GitHub Pages static deployment; there is deliberately no proxy/server fallback.

## MangaTown

MangaTown is included as a source. Chapter URLs carry their page number (for example `/c015/4.html`); the reader loads the requested chapter-page document and extracts its image.

## Files

The GitHub Pages site is at the repository root. `vendor/libcurl.mjs` and `vendor/libcurl.wasm` are locally bundled for tunnel transports. The original Node server remains under `amalgam/` for users who want its legacy server features, but is not needed or used by the hosted page.
