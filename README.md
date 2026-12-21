# b-manga
[https://mightyhammerheadtree.github.io/read]
A browser-only manga reader designed for static hosting. The site is served from the repository root and can be deployed to GitHub Pages; it does not require Node.js or an application server.

A browser-only manga reader designed for static hosting. The site is served from the repository root and can be deployed to GitHub Pages; it does not require Node.js or an application server. App assets use relative paths so the site works from a GitHub Pages project path such as `/read/`.

## Deploy

Enable GitHub Pages with the repository's Pages workflow. It publishes the static root on pushes to `main` and manual workflow runs. For local preview, serve the root with any static file server, for example `python3 -m http.server 8000`.

## Sources and networking

Search runs MangaTown and MangaFox/FanFox concurrently and merges results with matching titles, showing how many searchable sources list each manga. Additions can opt into search through the source registry. When a manga is opened, b-manga queries the configured chapter sources concurrently, matches results by title, merges matching chapters, and keeps each provider as a page fallback. Adapters use a common `search → details → pages` contract so providers can be added independently. The source manager caps concurrent provider work to keep large source sets usable.

Built-in adapters include MangaTown, MangaTaro, MangaFox/FanFox, WeebCentral, and custom Madara sites. AniList and MangaUpdates provide supplemental metadata and cover art. Chapter lists default to newest-to-oldest and can be switched to oldest-to-newest in Settings. FanFox reader pages use `/manga/<slug>/cNNN/page.html`; MangaTown follows chapter page navigation; MangaTaro reads actual `/read/<slug>/chN-id` links and enumerates image filenames rather than assuming chapter IDs are sequential. Page images are loaded through the network layer.

Automatic requests try browser fetch, then Pulsar and Wisp. Browser direct requests are subject to CORS; tunnels use bundled libcurl.js for HTTP/TLS, with Pulsar's WebRTC DataChannel transport and Wisp's WebSocket relay. Relay availability and source-site blocks remain outside the static app's control. Reading history and chapter progress are stored only in browser local storage; there is no import or export feature. Chapter archives are downloaded client-side as CBZ files.

## Project contents

- `index.html`, `app.js`, `app.css`: static application
- `connectors.js`: source registry and dispatch
- `sources/`: individual source adapters and the shared provider manager (`sources/manager.js`)
- `net.js`, `pulsar.js`: browser networking and tunnel transports
- `vendor/`: bundled libcurl.js JavaScript and WebAssembly
- `.github/workflows/pages.yml`: GitHub Pages deployment
