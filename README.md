# b-manga
[https://mightyhammerheadtree.github.io/read]
A browser-only manga reader designed for static hosting. The site is served from the repository root and can be deployed to GitHub Pages; it does not require Node.js or an application server.

A browser-only manga reader designed for static hosting. The site is served from the repository root and can be deployed to GitHub Pages; it does not require Node.js or an application server. App assets use relative paths so the site works from a GitHub Pages project path such as `/read/`.

## Deploy

Enable GitHub Pages with the repository's Pages workflow. It publishes the static root on pushes to `main` and manual workflow runs. For local preview, serve the root with any static file server, for example `python3 -m http.server 8000`.

## Sources and networking

Search checks the searchable sources and groups matching titles while preserving each provider's own manga ID. On a manga page, the chapter-source dropdown fetches details from one selected provider and replaces the chapter list with that provider's chapters; it does not merge chapter lists from other sites. Adapters use a common `search → details → pages` contract so providers can be added independently.

Built-in adapters include MangaTown, MangaTaro, MangaFox/FanFox, and custom Madara sites. AniList and MangaUpdates provide supplemental metadata and cover art. Chapter lists default to newest-to-oldest and can be switched to oldest-to-newest in Settings. FanFox reader pages use `/manga/<slug>/cNNN/page.html`; MangaTown follows chapter page navigation; MangaTaro opens the first chapter linked from a manga page, scrapes that chapter's next-chapter link while collecting its images, and follows the real link on reader navigation rather than guessing chapter IDs. The reader uses continuous scrolling with fit-width, fit-height, or original-size image display. Page images are loaded through the network layer.

Automatic requests try browser fetch, then Pulsar and Wisp. Browser direct requests are subject to CORS; tunnels use bundled libcurl.js for HTTP/TLS, with Pulsar's WebRTC DataChannel transport and Wisp's WebSocket relay. Relay availability and source-site blocks remain outside the static app's control. Reading history and chapter progress are stored only in browser local storage; there is no import or export feature. Chapter archives are downloaded client-side as CBZ files.

## Project contents

- `index.html`, `app.js`, `app.css`: static application
- `connectors.js`: source registry and dispatch
- `sources/`: individual source adapters and the shared provider manager (`sources/manager.js`)
- `net.js`, `pulsar.js`: browser networking and tunnel transports
- `vendor/`: bundled libcurl.js JavaScript and WebAssembly
- `.github/workflows/pages.yml`: GitHub Pages deployment
