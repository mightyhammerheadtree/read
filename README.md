# Amalgam

A browser-only manga reader designed for static hosting. The site is served from the repository root and can be deployed to GitHub Pages; it does not require Node.js or any application server. App assets use relative paths so the site works from a GitHub Pages project path such as `/read/`.

## Deploy

Enable GitHub Pages with the repository's Pages workflow. It publishes the static root on pushes to `main` and manual workflow runs. For local preview, serve the root with any static file server, for example `python3 -m http.server 8000`.

## Sources and networking

Automatic requests try browser fetch, then Pulsar and Wisp. Browser direct requests are subject to CORS; tunnels use bundled libcurl.js for HTTP/TLS, with Pulsar's WebRTC DataChannel transport and Wisp's WebSocket relay. You can configure relay endpoints in Settings. HTTP blocks and transient errors trigger failover. Relay availability and source-site blocks remain outside the static app's control.

MangaDex and MangaTown are included, alongside Comick, WeebCentral, and Madara sites. Libraries and reading progress are saved in the browser's local storage. Chapter archives are downloaded client-side as CBZ files.

## Project contents

- `index.html`, `app.js`, `app.css`: static application
- `connectors.js`, `net.js`, `pulsar.js`: source integrations and networking
- `vendor/`: bundled libcurl.js JavaScript and WebAssembly
- `.github/workflows/pages.yml`: GitHub Pages deployment
