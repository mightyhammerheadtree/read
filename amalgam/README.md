# Amalgam

A browser-native manga reader and downloader — a merger of four open-source
projects' ideas, rebuilt to run as one local web app with **zero npm
dependencies**:

| ancestor | what it contributed |
| --- | --- |
| [HakuNeko](https://github.com/manga-download/hakuneko) | the connector architecture: one pluggable source per site, search → series → chapters → pages |
| [manga-tui](https://github.com/josueBarretogit/manga-tui) | the reading experience: MangaDex-first, long-strip / single-page reader with fit modes |
| [Suwayomi-Server](https://github.com/Suwayomi/Suwayomi-Server) | the local-server shape: a `node server.js` that owns your library, reading progress and a server-side download manager |
| [komf](https://github.com/Snd-R/komf) | metadata aggregation: AniList + MangaUpdates lookups alongside any series |

## Run it

```
node server.js          # or: ./start.sh (linux/mac) · start.bat (windows)
```

Open **http://localhost:5199**. No `npm install`, no build step — Node's
built-ins only (tested with Node 16+).

- `PORT=8080 HOST=0.0.0.0 node server.js` — custom port / LAN access
- data (library, downloads) lives in `./data/`

## Sources (the point)

| source | engine | notes |
| --- | --- | --- |
| **MangaDex** | JSON API | works everywhere, honest app User-Agent (their edge challenges fake browser UAs) |
| **Comick** | JSON API | the API sits behind a JS challenge; the connector follows it automatically — if your network is blocked, switch to the Pulsar/WISP backend or a different IP |
| **WeebCentral** | HTML | MangaSee/Manga4Life successor; some networks get Cloudflare challenges |
| **any Madara site** | HTML engine | hundreds of sites run the Madara WordPress theme — add your own in Settings with just a base URL (one bundled example: MangaSushi) |

Metadata for any series is one click in the detail view: AniList + MangaUpdates
covers, scores, genres, descriptions (komf heritage).

Why these and not hundreds? HakuNeko/Tachiyomi-style site lists rot fast (this
build dropped Manganato, Bato, MangaKatana and Asura's old Madara pages during
development alone — each went dark or rewrote their stack mid-build). The
survivors here are API-stable; the Madara engine + custom-site box covers the
long tail.

## Network backends (tunnels)

Every request the app makes is routed by one layer (`public/net.js`) with
automatic failover:

| backend | how | when |
| --- | --- | --- |
| **direct** | plain `fetch()` | CORS-open APIs (MangaDex, AniList, MangaUpdates) |
| **server** | the local node server's `/p/` proxy | default for scraping when served by `node server.js` |
| **pulsar** | WebRTC DataChannels → raw TCP, TLS+HTTP by libcurl.js | the recommended tunnel — no relay URL needed, just an IP |
| **wisp** | websocket relay → TCP, TLS+HTTP by libcurl.js | wisp deployments (e.g. `wss://…/wisp/`) |

[Pulsar](https://github.com/abndnce/pulsar) is the recommended transport: the
browser speaks raw TCP over WebRTC directly to a Pulsar server (default
`216.250.119.217:4393`), so no websocket relay sits in the path. The client in
`public/pulsar.js` is a faithful port of the official client (0k): handcrafted
SDP with the fixed ICE credentials and certificate fingerprint, a keepalive
channel, and one `socket/host:port` DataChannel per TCP connection.

WISP mode uses [libcurl.js](https://github.com/ading2210/libcurl.js)'s built-in
wisp client (bundled in `public/vendor/`, LGPL-3.0).

**Why no Scramjet backend?** Scramjet is a full browser-in-browser *client*
(a large wasm application), not a simple tunnel protocol — its wire format is
embedded in the Rust/wasm client with no published byte-level spec, so it can't
be wired as a transport for this app's requests. Scramjet deployments reach the
internet through wisp-style relays, which the WISP backend already covers.
Pulsar and WISP are both first-class here.

Settings → *test tunnels* verifies each transport live.

## Downloads

- **cbz** button on any chapter — fetches the pages through the active backend
  and packages a `.cbz` in the browser (no server needed).
- **srv** button — queues the chapter on the local server, which downloads it
  to `data/downloads/<source>/<series>/<chapter>.cbz` Suwayomi-style; watch
  progress in the Downloads view.

## Layout

```
server.js            zero-dep server: static hosting, /p/ proxy, library API, download manager
public/
  index.html         app shell
  app.js             views, library, reader, downloads
  app.css            AMOLED-black minimal styling
  connectors.js      the four source engines + metadata
  net.js             backend routing + failover
  pulsar.js          Pulsar WebRTC tunnel client (libcurl transport adapter)
  zip.js             CBZ writer (STORE + CRC32, no deps)
  vendor/            libcurl.js (LGPL-3.0) — TLS+HTTP inside the tunnels
data/                created at runtime: library.json, downloads/
```

## Reading

Click a chapter → the reader. Controls: fit width / fit height / original,
long-strip vs single-page (arrow keys + reading direction toggle), chapter
prev/next, `Esc` to close. Reading position and read chapters are stored in the
library (server-side when available, localStorage otherwise) and the Library
view offers a *continue* button per series.

## Licenses

- app code: MIT
- libcurl.js (bundled): LGPL-3.0 — https://github.com/ading2210/libcurl.js
- Pulsar protocol: MIT — https://github.com/abndnce/pulsar
