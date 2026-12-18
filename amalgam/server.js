#!/usr/bin/env node
// Amalgam — local server. Zero npm dependencies, Node built-ins only.
//
//   node server.js            (then open http://localhost:5199)
//
//   PORT=8080 HOST=0.0.0.0 node server.js
//
// Responsibilities:
//   - serves the web app from ./public
//   - /p/?url=...   direct outbound proxy (CORS-free fetching for the browser)
//   - /api/library  favorites + reading progress, persisted in ./data
//   - /api/downloads server-side chapter downloads saved as .cbz in ./data/downloads
//
// Lineage: Suwayomi-Server's shape (a self-contained local server exposing the
// library and a download manager to a web UI), HakuNeko's job (fetching manga
// pages with the right headers), all in one file.

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DOWNLOADS_DIR = path.join(DATA_DIR, 'downloads');
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');

const PORT = parseInt(process.env.PORT || '5199', 10);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY = 20 * 1024 * 1024;
const MAX_REDIRECTS = 5;

fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

// ------------------------------------------------------------------ helpers --

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.cbz': 'application/vnd.comicbook+zip', '.zip': 'application/zip',
};

function send(res, status, body, headers = {}) {
  const h = Object.assign({ 'Access-Control-Allow-Origin': '*' }, headers);
  if (typeof body === 'string') {
    body = Buffer.from(body);
    if (!h['Content-Type']) h['Content-Type'] = 'text/plain; charset=utf-8';
  }
  h['Content-Length'] = body.length;
  res.writeHead(status, h);
  res.end(body);
}

function sendJSON(res, status, obj) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json' });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sanitizeName(s) {
  return String(s || '').replace(/[^\w .,#()'’-]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'untitled';
}

// tiny cookie jar so challenge flows (Comick) survive across /p/ requests
const cookieJar = new Map(); // host -> {name: value}
function storeCookies(host, setCookies) {
  if (!setCookies) return;
  const list = Array.isArray(setCookies) ? setCookies : [setCookies];
  const jar = cookieJar.get(host) || new Map();
  for (const sc of list) {
    const m = /^([^=]+)=([^;]*)/.exec(sc);
    if (m) jar.set(m[1].trim(), m[2]);
  }
  cookieJar.set(host, jar);
  if (cookieJar.size > 500) cookieJar.delete(cookieJar.keys().next().value);
}
function cookieHeader(host) {
  const jar = cookieJar.get(host);
  if (!jar || !jar.size) return null;
  return [...jar.entries()].map(([k, v]) => k + '=' + v).join('; ');
}

function isPrivateIP(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '::1' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h.endsWith('.internal')) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

// fetch a URL server-side, following redirects, streaming the response back.
function proxyFetch(targetUrl, { method = 'GET', headers = {}, body = null }, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(targetUrl); } catch (e) { return reject(new Error('invalid url')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('only http/https'));
    if (isPrivateIP(u.hostname)) return reject(new Error('private hosts are blocked'));

    const lib = u.protocol === 'https:' ? https : http;
    const reqHeaders = Object.assign({}, headers);
    const cookies = cookieHeader(u.hostname);
    if (cookies) reqHeaders['Cookie'] = cookies;
    if (!reqHeaders['User-Agent'] && !reqHeaders['user-agent']) {
      reqHeaders['User-Agent'] = 'Amalgam/1.0 (local manga reader)';
    }

    const req = lib.request(u, { method, headers: reqHeaders }, (res) => {
      storeCookies(u.hostname, res.headers['set-cookie']);
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < MAX_REDIRECTS) {
        res.resume(); // discard
        const next = new URL(res.headers.location, u).toString();
        return resolve(proxyFetch(next, { method: res.statusCode === 303 ? 'GET' : method, headers, body }, redirects + 1));
      }
      resolve(res);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(new Error('timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

// ------------------------------------------------------------------ library --

let library = {};
try { library = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8')); } catch (_) { library = {}; }

let libSaveTimer = null;
function saveLibrary() {
  clearTimeout(libSaveTimer);
  libSaveTimer = setTimeout(() => {
    const tmp = LIBRARY_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(library, null, 2), () => fs.rename(tmp, LIBRARY_FILE, () => {}));
  }, 250);
}

// ---------------------------------------------------------------- zip (cbz) --

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function zipStore(entries) { // entries: [{name, data: Buffer}] -> Buffer
  const parts = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const time = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const date = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;

  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(e.data.length, 18); local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    parts.push(local, e.data);

    const cd = Buffer.alloc(46 + name.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(e.data.length, 20); cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    name.copy(cd, 46);
    central.push(cd);

    offset += local.length + e.data.length;
  }

  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, eocd]);
}

// ------------------------------------------------------------- downloads -----

const queue = [];
const active = new Set();
const MAX_CONCURRENT_CHAPTERS = 2;

function downloadStatus(job) {
  return { id: job.id, manga: job.mangaTitle, chapter: job.chapterLabel, source: job.sourceName, done: job.done, total: job.total, status: job.status, error: job.error, file: job.file ? path.relative(DOWNLOADS_DIR, job.file) : null };
}

function pumpQueue() {
  while (active.size < MAX_CONCURRENT_CHAPTERS && queue.length) {
    const job = queue.shift();
    active.add(job);
    runChapterJob(job).catch(e => { job.status = 'error'; job.error = String(e && e.message || e); })
      .finally(() => { active.delete(job); pumpQueue(); });
  }
}

function fetchBuffer(url, headers = {}) {
  return new Promise((resolve, reject) => {
    proxyFetch(url, { headers })
      .then(res => {
        if (res.statusCode >= 400) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + ' for ' + url)); }
        const chunks = [];
        let size = 0;
        res.on('data', c => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
        res.on('end', () => size > MAX_BODY ? reject(new Error('image too large')) : resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      })
      .catch(reject);
  });
}

async function runChapterJob(job) {
  job.status = 'downloading';
  const dir = path.join(DOWNLOADS_DIR, sanitizeName(job.sourceName), sanitizeName(job.mangaTitle));
  fs.mkdirSync(dir, { recursive: true });
  const entries = [];
  for (let i = 0; i < job.pages.length; i++) {
    const p = job.pages[i];
    const headers = {};
    if (p.referer) headers['Referer'] = p.referer;
    // MangaDex's edge/CDN rejects fake browser UAs — use an honest one there,
    // a browser UA everywhere else (scraped sites usually want one).
    let host = '';
    try { host = new URL(p.url).hostname; } catch (_) {}
    const mdish = host === 'mangadex.org' || host.endsWith('.mangadex.org') || host.endsWith('.mangadex.network');
    headers['User-Agent'] = mdish
      ? 'Amalgam/1.0 (local manga reader)'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    try {
      const buf = await fetchBuffer(p.url, headers);
      const e = (p.url.match(/\.(png|jpe?g|webp|gif)/i) || [])[1] || 'jpg';
      entries.push({ name: String(i + 1).padStart(4, '0') + '.' + e, data: buf });
    } catch (err) {
      // keep a placeholder page instead of failing the whole chapter
      entries.push({ name: String(i + 1).padStart(4, '0') + '.txt', data: Buffer.from('failed: ' + p.url) });
    }
    job.done = i + 1;
  }
  const cbz = zipStore(entries);
  const file = path.join(dir, sanitizeName(job.chapterLabel) + '.cbz');
  fs.writeFileSync(file, cbz);
  job.file = file;
  job.status = 'done';
}

function enqueueChapterJob(body) {
  const job = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    sourceId: body.sourceId || 'src', sourceName: body.sourceName || body.sourceId || 'src',
    mangaId: body.mangaId || '', mangaTitle: body.mangaTitle || 'untitled',
    chapterId: body.chapterId || '', chapterLabel: body.chapterLabel || 'chapter',
    pages: Array.isArray(body.pages) ? body.pages : [],
    done: 0, total: (body.pages || []).length, status: 'queued', error: null, file: null,
  };
  queue.push(job);
  pumpQueue();
  return job.id;
}

function listDownloadedFiles() {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.cbz')) {
        let st; try { st = fs.statSync(full); } catch (_) { continue; }
        const rel = path.relative(DOWNLOADS_DIR, full).split(path.sep);
        out.push({ source: rel[0], manga: rel[1] || '', file: e.name, size: st.size, at: st.mtimeMs, path: path.relative(DOWNLOADS_DIR, full) });
      }
    }
  };
  walk(DOWNLOADS_DIR);
  return out.sort((a, b) => b.at - a.at);
}

// ------------------------------------------------------------------ routing --

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;

  try {
    // ---- proxy ------------------------------------------------------------
    if (p === '/p/') {
      const target = u.searchParams.get('url');
      if (!target) return send(res, 400, 'missing url');
      const headers = {};
      const ref = u.searchParams.get('ref');
      const ua = u.searchParams.get('ua');
      if (ref) headers['Referer'] = ref;
      if (ua) headers['User-Agent'] = ua;
      const body = (req.method === 'POST' || req.method === 'PUT') ? await readBody(req) : null;
      if (req.headers['content-type'] && body) headers['Content-Type'] = req.headers['content-type'];

      const upstream = await proxyFetch(target, { method: req.method, headers, body });
      if (upstream.statusCode >= 400) {
        upstream.resume();
        return send(res, 502, 'upstream HTTP ' + upstream.statusCode, { 'x-upstream-status': String(upstream.statusCode) });
      }
      const outHeaders = {};
      const ct = upstream.headers['content-type'];
      if (ct) outHeaders['Content-Type'] = ct;
      const cl = upstream.headers['content-length'];
      if (cl) outHeaders['Content-Length'] = cl;
      outHeaders['Cache-Control'] = 'public, max-age=3600';
      res.writeHead(200, outHeaders);
      upstream.pipe(res);
      return;
    }

    // ---- api --------------------------------------------------------------
    if (p === '/api/ping') return sendJSON(res, 200, { ok: true, app: 'amalgam', version: '1.0.0' });

    if (p === '/api/library') {
      if (req.method === 'GET') {
        return sendJSON(res, 200, Object.values(library));
      }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        if (!body || !body.sourceId || !body.mangaId) return sendJSON(res, 400, { error: 'sourceId and mangaId required' });
        const key = body.sourceId + ':' + body.mangaId;
        const existing = library[key] || {};
        library[key] = Object.assign({}, existing, body, { key, addedAt: existing.addedAt || Date.now() });
        saveLibrary();
        return sendJSON(res, 200, library[key]);
      }
      if (req.method === 'DELETE') {
        const key = u.searchParams.get('key');
        if (!key || !library[key]) return sendJSON(res, 404, { error: 'not found' });
        delete library[key];
        saveLibrary();
        return sendJSON(res, 200, { ok: true });
      }
    }

    if (p === '/api/downloads') {
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        if (!body || !Array.isArray(body.pages) || !body.pages.length) return sendJSON(res, 400, { error: 'pages required' });
        const id = enqueueChapterJob(body);
        return sendJSON(res, 200, { ok: true, id });
      }
      if (req.method === 'GET') {
        return sendJSON(res, 200, {
          queue: [...active].map(downloadStatus).concat(queue.map(downloadStatus)),
          files: listDownloadedFiles(),
        });
      }
      if (req.method === 'DELETE') {
        const rel = u.searchParams.get('path');
        if (!rel) return sendJSON(res, 400, { error: 'path required' });
        const full = path.join(DOWNLOADS_DIR, rel);
        if (!full.startsWith(DOWNLOADS_DIR)) return sendJSON(res, 400, { error: 'bad path' });
        try { fs.unlinkSync(full); return sendJSON(res, 200, { ok: true }); }
        catch (e) { return sendJSON(res, 404, { error: 'not found' }); }
      }
    }

    if (p === '/api/downloads/file') {
      const rel = u.searchParams.get('path');
      if (!rel) return send(res, 400, 'path required');
      const full = path.join(DOWNLOADS_DIR, rel);
      if (!full.startsWith(DOWNLOADS_DIR)) return send(res, 400, 'bad path');
      let data;
      try { data = fs.readFileSync(full); } catch (_) { return send(res, 404, 'not found'); }
      return send(res, 200, data, {
        'Content-Type': 'application/vnd.comicbook+zip',
        'Content-Disposition': 'attachment; filename="' + path.basename(full).replace(/"/g, '') + '"',
      });
    }

    // ---- static -----------------------------------------------------------
    let filePath = path.normalize(path.join(PUBLIC_DIR, p === '/' ? 'index.html' : p));
    if (!filePath.startsWith(PUBLIC_DIR)) return send(res, 403, 'forbidden');
    let stat;
    try { stat = fs.statSync(filePath); } catch (_) { return send(res, 404, 'not found'); }
    if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    const immutable = p.startsWith('/vendor/');
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (e) {
    sendJSON(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Amalgam — manga amalgamation reader/downloader');
  console.log('  -------------------------------------------');
  console.log('  open:  http://' + (HOST === '0.0.0.0' ? 'localhost' : HOST) + ':' + PORT);
  if (HOST === '0.0.0.0') console.log('  LAN:   listening on all interfaces');
  console.log('  data:  ' + DATA_DIR);
  console.log('');
});
