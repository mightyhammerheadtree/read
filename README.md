# Amalgam

A browser-only manga reader designed for static hosting. The site is served from the repository root and can be deployed to GitHub Pages; it does not require Node.js or any application server. App assets use relative paths so the site works from a GitHub Pages project path such as `/read/`.

## Deploy

Enable GitHub Pages with the repository's Pages workflow. It publishes the static root on pushes to `main` and manual workflow runs. For local preview, serve the root with any static file server, for example `python3 -m http.server 8000`.

## Sources and networking

Automatic requests try browser fetch, then Pulsar and Wisp. Browser direct requests are subject to CORS; tunnels use bundled libcurl.js for HTTP/TLS, with Pulsar's WebRTC DataChannel transport and Wisp's WebSocket relay. You can configure relay endpoints in Settings. HTTP blocks and transient errors trigger failover. Relay availability and source-site blocks remain outside the static app's control.

MangaTown is first-listed in the source picker; MangaDex remains the default search source to preserve its broader title results. Comick, WeebCentral, and Madara sites are also available. Chapter lists default to newest-to-oldest and can be switched to oldest-to-newest in Settings. MangaTown's `/c015/4.html`-style page URLs are followed through the chapter's page navigation and each page image is loaded through the selected network backend. Libraries and reading progress are saved in the browser's local storage. Chapter archives are downloaded client-side as CBZ files.

## Project contents

- `index.html`, `app.js`, `app.css`: static application
- `connectors.js`: source registry and dispatch
- `sources/`: one adapter module per manga source (MangaTown, MangaDex, Comick, WeebCentral, Madara) and metadata provider
- `net.js`, `pulsar.js`: browser networking and tunnel transports
- `vendor/`: bundled libcurl.js JavaScript and WebAssembly
- `.github/workflows/pages.yml`: GitHub Pages deployment
