// Amalgam — browser app. Vanilla JS, no frameworks.
//
// Views: Search, Library, Downloads, Settings, manga detail, reader overlay.
// All network goes through net.js (direct / local server / Pulsar / WISP).

import Net from './net.js';
import { sources, getEngine, search as srcSearch, details as srcDetails, pages as srcPages, metaLookup } from './connectors.js';
import { makeZip, saveBlob } from './zip.js';

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ------------------------------------------------------------------ state ----

const DEFAULTS = {
  backend: 'auto',
  pulsarHost: '216.250.119.217',
  pulsarPort: 4393,
  wispUrl: 'wss://truffled.lol/wisp/',
  customSites: [],   // {id, name, base}
  fit: 'width', mode: 'strip', dir: 'ltr',
  lastSource: 'mangadex',
};

const S = {
  settings: JSON.parse(JSON.stringify(DEFAULTS)),
  lib: [],
  server: false,
  detail: null,        // current detail object + source ref
  search: { query: '', page: 1, results: [], loading: false },
  pollTimer: null,
};

function loadSettings() {
  try { Object.assign(S.settings, JSON.parse(localStorage.getItem('amalgam') || '{}')); } catch (_) {}
  const stored = S.settings;
  S.settings = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), stored);
  if (!Array.isArray(S.settings.customSites)) S.settings.customSites = [];
}
function saveSettings() { localStorage.setItem('amalgam', JSON.stringify(S.settings)); }

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 't ' + type;
  el.textContent = msg;
  $('#toast').appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

// ----------------------------------------------------------------- library ---

async function libLoad() {
  let items = null;
  if (S.server) {
    try { items = await (await fetch('/api/library')).json(); } catch (_) {}
  }
  if (!items) {
    try { items = JSON.parse(localStorage.getItem('amalgam-lib') || '[]'); } catch (_) { items = []; }
  }
  S.lib = Array.isArray(items) ? items : [];
}

async function libPersist() {
  localStorage.setItem('amalgam-lib', JSON.stringify(S.lib));
  if (S.server) {
    for (const item of S.lib) fetch('/api/library', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(item),
    }).catch(() => {});
  }
}

function libKey(sourceId, mangaId) { return sourceId + ':' + mangaId; }
function libFind(sourceId, mangaId) { return S.lib.find(i => libKey(i.sourceId, i.mangaId) === libKey(sourceId, mangaId)) || null; }

async function libAdd(item) {
  if (libFind(item.sourceId, item.mangaId)) return;
  S.lib.push(Object.assign({ addedAt: Date.now(), reads: {}, progress: null }, item));
  await libPersist();
  renderNetline();
}

async function libRemove(key) {
  const i = S.lib.findIndex(x => libKey(x.sourceId, x.mangaId) === key);
  if (i >= 0) S.lib.splice(i, 1);
  if (S.server) fetch('/api/library?key=' + encodeURIComponent(key), { method: 'DELETE' }).catch(() => {});
  await libPersist();
}

async function libUpdate(item) {
  if (!libFind(item.sourceId, item.mangaId)) S.lib.push(item);
  await libPersist();
}

// ------------------------------------------------------------- source utils --

function allSources() { return sources(S.settings.customSites); }
function sourceById(id) { return allSources().find(s => s.id === id) || null; }

async function loadImageInto(img, url) {
  if (!url) return;
  try { img.src = await Net.loadImage(url); }
  catch (_) { img.classList.add('muted'); }
}

// ------------------------------------------------------------------ router ---

const views = { search: renderSearch, library: renderLibrary, downloads: renderDownloads, settings: renderSettings, manga: renderDetail };

function route() {
  stopPolling();
  const hash = location.hash.replace(/^#\/?/, '') || 'search';
  const [name, a, b] = hash.split('/');
  const view = views[name] ? name : 'search';
  $$('#side nav a').forEach(el => el.classList.toggle('active', el.dataset.nav === view));
  $('#reader').hidden = true;
  if (view === 'manga') {
    const sourceId = decodeURIComponent(a || '');
    const mangaId = decodeURIComponent(b || '');
    renderDetail(sourceId, mangaId);
  } else {
    views[view]();
  }
}

window.addEventListener('hashchange', route);

// ------------------------------------------------------------------ search ---

async function renderSearch() {
  const main = $('#main');
  main.innerHTML = `
    <div class="srcbar" id="srcbar"></div>
    <div class="searchbar">
      <input type="text" id="q" placeholder="search manga…" value="${esc(S.search.query)}">
      <button class="primary" id="go">search</button>
    </div>
    <div class="grid" id="results"></div>
    <div class="empty" id="sempty" hidden></div>
    <div class="pager" id="spager"></div>`;

  const bar = $('#srcbar');
  for (const s of allSources()) {
    const b = document.createElement('button');
    b.textContent = s.name;
    b.classList.toggle('on', s.id === S.settings.lastSource);
    b.onclick = () => {
      S.settings.lastSource = s.id; saveSettings();
      $$('#srcbar button').forEach(x => x.classList.toggle('on', x.textContent === s.name));
      S.search.results = []; S.search.page = 1;
      renderSearchResults();
    };
    bar.appendChild(b);
  }

  const run = async (reset = true) => {
    S.search.query = $('#q').value.trim();
    if (!S.search.query) return;
    if (reset) { S.search.page = 1; S.search.results = []; }
    await doSearch();
  };

  $('#go').onclick = () => run(true);
  $('#q').addEventListener('keydown', e => { if (e.key === 'Enter') run(true); });
  renderSearchResults();
}

async function doSearch() {
  S.search.loading = true;
  renderSearchResults();
  try {
    const src = sourceById(S.settings.lastSource) || allSources()[0];
    const res = await srcSearch(src, S.search.query, S.search.page);
    S.search.results = S.search.results.concat(res);
    if (!res.length) toast('no results', '');
  } catch (e) { toast(e.message, 'err'); }
  S.search.loading = false;
  renderSearchResults();
}

function renderSearchResults() {
  const grid = $('#results'), empty = $('#sempty'), pager = $('#spager');
  if (!grid) return;
  grid.innerHTML = '';
  for (const r of S.search.results) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<img class="cov" alt=""><div class="t">${esc(r.title)}</div><button class="add" title="add to library">+</button>`;
    loadImageInto(card.querySelector('img'), r.cover);
    const inLib = !!libFind(S.settings.lastSource, r.id);
    const add = card.querySelector('.add');
    add.classList.toggle('in', inLib);
    add.onclick = async (e) => {
      e.stopPropagation();
      const src = sourceById(S.settings.lastSource);
      await libAdd({ key: libKey(src.id, r.id), sourceId: src.id, sourceName: src.name, mangaId: r.id, title: r.title, cover: r.cover });
      add.classList.add('in');
      toast('added to library', 'ok');
    };
    card.onclick = () => { location.hash = '#/manga/' + encodeURIComponent(S.settings.lastSource) + '/' + encodeURIComponent(r.id); };
    grid.appendChild(card);
  }
  empty.hidden = !!S.search.results.length || !S.search.query;
  empty.textContent = S.search.loading ? 'searching…' : (S.search.query ? 'nothing found' : 'search a title to begin');
  pager.innerHTML = '';
  if (S.search.results.length) {
    const more = document.createElement('button');
    more.textContent = S.search.loading ? 'loading…' : 'load more';
    more.disabled = S.search.loading;
    more.onclick = () => { S.search.page++; doSearch(); };
    pager.appendChild(more);
  }
}

// ------------------------------------------------------------------ detail ---

async function renderDetail(sourceId, mangaId) {
  const main = $('#main');
  const src = sourceById(sourceId);
  if (!src) { location.hash = '#/search'; return; }
  main.innerHTML = `<div class="empty">loading…</div>`;

  let d;
  try { d = await srcDetails(src, mangaId); }
  catch (e) { main.innerHTML = `<div class="empty">failed to load: ${esc(e.message)}</div>`; return; }

  d.source = src;
  d.mangaId = mangaId;
  S.detail = d;

  const libItem = libFind(sourceId, mangaId);
  const inLib = !!libItem;
  const reads = (libItem && libItem.reads) || {};

  main.innerHTML = `
    <div class="row" style="margin-bottom:16px">
      <button id="back">‹ back</button>
      <button id="toggle-lib" class="${inLib ? '' : 'primary'}">${inLib ? 'remove from library' : '+ library'}</button>
      <button id="read-first">read first chapter</button>
      ${libItem && libItem.progress ? '<button id="continue">continue: ' + esc(libItem.progress.label) + '</button>' : ''}
      <button id="meta-btn">info</button>
    </div>
    <div class="detail">
      <img class="cov" alt="">
      <div>
        <h1 id="d-title"></h1>
        <div class="meta-line" id="d-meta1"></div>
        <div class="meta-line" id="d-meta2"></div>
        <div class="desc" id="d-desc"></div>
        <div class="meta-line" id="d-chapters"></div>
        <div class="row" style="margin:8px 0 4px">
          <button class="small" id="dl-all">download all chapters (server)</button>
        </div>
        <div class="chapterlist" id="chlist"></div>
      </div>
    </div>
    <h2>Metadata</h2>
    <div class="metacards" id="metacards"></div>`;

  $('#back').onclick = () => history.back();
  loadImageInto($('.detail img.cov'), d.cover);
  $('#d-title').textContent = d.title;
  $('#d-meta1').textContent = [d.status, d.year].filter(Boolean).join(' · ');
  $('#d-meta2').textContent = [d.authors && d.authors.join(', '), d.genres && d.genres.join(', ')].filter(Boolean).join(' · ');
  $('#d-desc').textContent = (d.description || '').slice(0, 1200);
  $('#d-chapters').textContent = d.chapters.length + ' chapters — newest first (click a chapter to read)';

  $('#toggle-lib').onclick = async () => {
    if (libFind(sourceId, mangaId)) {
      await libRemove(libKey(sourceId, mangaId));
      $('#toggle-lib').textContent = '+ library';
      $('#toggle-lib').classList.add('primary');
      toast('removed from library', '');
    } else {
      await libAdd({ key: libKey(sourceId, mangaId), sourceId, sourceName: src.name, mangaId, title: d.title, cover: d.cover });
      $('#toggle-lib').textContent = 'remove from library';
      $('#toggle-lib').classList.remove('primary');
      toast('added to library', 'ok');
    }
  };

  const readAt = async (idx) => {
    const item = libFind(sourceId, mangaId) || { key: libKey(sourceId, mangaId), sourceId, sourceName: src.name, mangaId, title: d.title, cover: d.cover, reads: {} };
    item.reads = item.reads || {};
    if (!Number.isInteger(idx) || idx < 0 || idx >= d.chapters.length || !d.chapters[idx]) {
      toast(d.chapters.length ? 'chapter is no longer available' : 'no chapters available', 'err');
      return;
    }
    item.reads[d.chapters[idx].id] = true;
    item.progress = { chapterId: d.chapters[idx].id, label: d.chapters[idx].label, number: d.chapters[idx].number, index: idx };
    await libUpdate(item);
    openReader(d, idx);
  };
  $('#read-first').onclick = () => readAt(d.chapters.length - 1);
  const cont = $('#continue');
  if (cont) cont.onclick = () => { const i = d.chapters.findIndex(c => c.id === libItem.progress.chapterId); readAt(i >= 0 ? i : d.chapters.length - 1); };

  $('#meta-btn').onclick = async () => {
    const cards = $('#metacards');
    if (cards.childElementCount) { cards.innerHTML = ''; return; }
    cards.innerHTML = '<div class="muted">looking up AniList + MangaUpdates…</div>';
    const meta = await metaLookup(d.title);
    cards.innerHTML = '';
    for (const m of [meta.anilist, meta.mangaupdates]) {
      if (!m) continue;
      const el = document.createElement('div');
      el.className = 'metacard';
      el.innerHTML = `
        <div class="mt">${esc(m.provider)}${m.score ? ' · ' + esc(m.score) : ''}${m.year ? ' · ' + esc(m.year) : ''}${m.status ? ' · ' + esc(m.status) : ''}</div>
        <div class="row2">${m.cover ? '<img alt="">' : ''}<div><b>${esc(m.title)}</b><br><span class="muted small">${esc((m.genres || []).join(', '))}</span></div></div>
        <p>${esc((m.description || '').slice(0, 700))}</p>
        <a class="small" href="${esc(m.url)}" target="_blank" rel="noreferrer">open on ${esc(m.provider)} ↗</a>`;
      if (m.cover) loadImageInto(el.querySelector('img'), m.cover);
      cards.appendChild(el);
    }
    if (!cards.childElementCount) cards.innerHTML = '<div class="muted">no metadata found</div>';
  };

  $('#dl-all').onclick = async () => {
    if (!S.server) { toast('server downloads need the local server (node server.js)', 'err'); return; }
    let n = 0;
    for (const ch of d.chapters) { await enqueueServerDownload(d, ch); n++; }
    toast(n + ' chapters queued for server download', 'ok');
  };

  const list = $('#chlist');
  d.chapters.forEach((ch, idx) => {
    const row = document.createElement('div');
    row.className = 'chapter' + (reads[ch.id] ? ' read' : '') + (libItem && libItem.progress && libItem.progress.chapterId === ch.id ? ' current' : '');
    row.innerHTML = `<div class="cl">${esc(ch.label)}</div><div class="cd">${esc((ch.date || '').slice(0, 10))}</div>
      <div class="btns"><button title="download CBZ in browser" data-dl="cbz">cbz</button><button title="download on the server" data-dl="srv">srv</button></div>`;
    row.onclick = (e) => { if (e.target.dataset.dl) return; readAt(idx); };
    row.querySelector('[data-dl="cbz"]').onclick = () => downloadChapterCBZ(d, ch);
    row.querySelector('[data-dl="srv"]').onclick = () => enqueueServerDownload(d, ch).then(() => toast('queued on server', 'ok'));
    list.appendChild(row);
  });
}

// ------------------------------------------------------- chapter downloads ---

async function downloadChapterCBZ(d, ch) {
  toast('fetching pages…', '');
  let list;
  try { list = await srcPages(d.source, ch.id); }
  catch (e) { toast('failed: ' + e.message, 'err'); return; }
  const entries = [];
  for (let i = 0; i < list.length; i++) {
    try {
      const blobUrl = await Net.loadImage(list[i].url, list[i].referer);
      const buf = new Uint8Array(await (await fetch(blobUrl)).arrayBuffer());
      const ext = (list[i].url.match(/\.(png|jpe?g|webp|gif)/i) || [])[1] || 'jpg';
      entries.push({ name: String(i + 1).padStart(4, '0') + '.' + ext, data: buf });
    } catch (_) {
      entries.push({ name: String(i + 1).padStart(4, '0') + '.txt', data: new TextEncoder().encode('failed: ' + list[i].url) });
    }
    toast(`packaging ${i + 1}/${list.length}…`, '');
  }
  const zip = makeZip(entries);
  const safe = s => String(s).replace(/[^\w .,#()'’-]+/g, '_').slice(0, 80);
  saveBlob(zip, `${safe(d.title)} - ${safe(ch.label)}.cbz`);
  toast('CBZ saved (' + (zip.length / 1048576).toFixed(1) + ' MB)', 'ok');
}

async function enqueueServerDownload(d, ch) {
  if (!S.server) { toast('server downloads need the local server (node server.js)', 'err'); return; }
  let list;
  try { list = await srcPages(d.source, ch.id); }
  catch (e) { toast('failed: ' + e.message, 'err'); return; }
  await fetch('/api/downloads', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceId: d.source.id, sourceName: d.source.name,
      mangaId: d.mangaId || '', mangaTitle: d.title,
      chapterId: ch.id, chapterLabel: ch.label, pages: list,
    }),
  });
}

// ------------------------------------------------------------------ library --

function renderLibrary() {
  const main = $('#main');
  main.innerHTML = `<h1>Library</h1><div class="grid" id="lgrid"></div><div class="empty" id="lempty"></div>`;
  const grid = $('#lgrid');
  if (!S.lib.length) {
    $('#lempty').textContent = 'nothing saved yet — search something and press +';
    $('#lempty').hidden = false;
    return;
  }
  for (const item of S.lib.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))) {
    const card = document.createElement('div');
    card.className = 'card libcard';
    card.innerHTML = `
      <img class="cov" alt="">
      <div class="t">${esc(item.title)}</div>
      <div class="cont">
        ${item.progress ? '<button data-a="cont">continue ' + esc(item.progress.label) + '</button>' : ''}
        <button data-a="rm">remove</button>
      </div>
      <div class="small muted" style="margin-top:2px">${item.progress ? esc(item.progress.label) : 'not started'}</div>`;
    loadImageInto(card.querySelector('img'), item.cover);
    card.onclick = () => { location.hash = '#/manga/' + encodeURIComponent(item.sourceId) + '/' + encodeURIComponent(item.mangaId); };
    const contBtn = card.querySelector('[data-a="cont"]');
    if (contBtn) contBtn.onclick = (e) => {
      e.stopPropagation();
      location.hash = '#/manga/' + encodeURIComponent(item.sourceId) + '/' + encodeURIComponent(item.mangaId);
      const wait = setInterval(() => {
        if (S.detail && S.detail.source && S.detail.source.id === item.sourceId) {
          clearInterval(wait);
          const i = S.detail.chapters.findIndex(c => c.id === item.progress.chapterId);
          openReader(S.detail, i >= 0 ? i : S.detail.chapters.length - 1);
        }
      }, 120);
      setTimeout(() => clearInterval(wait), 8000);
    };
    card.querySelector('[data-a="rm"]').onclick = async (e) => {
      e.stopPropagation();
      await libRemove(libKey(item.sourceId, item.mangaId));
      renderLibrary();
    };
    grid.appendChild(card);
  }
}

// ---------------------------------------------------------------- downloads --

function stopPolling() { if (S.pollTimer) { clearInterval(S.pollTimer); S.pollTimer = null; } }

async function renderDownloads() {
  const main = $('#main');
  main.innerHTML = `<h1>Downloads</h1>
    <h2>Server queue</h2><div id="dqueue"></div>
    <h2>Finished on server</h2><div id="dfiles"></div>`;
  await pollDownloads();
  S.pollTimer = setInterval(pollDownloads, 2000);
}

async function pollDownloads() {
  const q = $('#dqueue'), f = $('#dfiles');
  if (!q || !f) return;
  if (!S.server) {
    q.innerHTML = '<div class="empty">the server-side downloader needs the local server — run <code>node server.js</code> and host this page from it</div>';
    f.innerHTML = '';
    return;
  }
  let d;
  try { d = await (await fetch('/api/downloads')).json(); }
  catch (_) { stopPolling(); return; }

  q.innerHTML = '';
  if (!d.queue.length) q.innerHTML = '<div class="muted small" style="padding:8px 0">queue is empty — use the “srv” button on a chapter</div>';
  for (const job of d.queue) {
    const el = document.createElement('div');
    el.className = 'job' + (job.status === 'error' ? ' error' : '');
    el.innerHTML = `
      <div class="row"><b class="small">${esc(job.manga)}</b><span class="muted small">${esc(job.chapter)}</span>
      <span class="muted small" style="margin-left:auto">${job.status}${job.error ? ': ' + esc(job.error) : ''}</span></div>
      <div class="bar"><div style="width:${job.total ? Math.round(100 * job.done / job.total) : 0}%"></div></div>`;
    q.appendChild(el);
  }

  f.innerHTML = '';
  if (!d.files.length) f.innerHTML = '<div class="muted small" style="padding:8px 0">nothing downloaded yet</div>';
  for (const file of d.files) {
    const el = document.createElement('div');
    el.className = 'file';
    el.innerHTML = `<div class="fn">${esc(file.manga)} / ${esc(file.file.replace(/\.cbz$/, ''))} <span class="muted">(${(file.size / 1048576).toFixed(1)} MB)</span></div>
      <a href="/api/downloads/file?path=${encodeURIComponent(file.path)}"><button>save</button></a>
      <button data-del="1">del</button>`;
    el.querySelector('[data-del]').onclick = async () => {
      await fetch('/api/downloads?path=' + encodeURIComponent(file.path), { method: 'DELETE' });
      pollDownloads();
    };
    f.appendChild(el);
  }
}

// ----------------------------------------------------------------- settings --

function renderSettings() {
  const main = $('#main');
  const st = S.settings;
  main.innerHTML = `
    <h1>Settings</h1>

    <div class="set-block">
      <h2>Network</h2>
      <label>backend</label>
      <select id="s-backend">
        <option value="auto">auto (failover: direct → server → pulsar → wisp)</option>
        <option value="direct">direct fetch only (CORS-friendly APIs)</option>
        <option value="server">local server proxy (/p/)</option>
        <option value="pulsar">pulsar tunnel (WebRTC)</option>
        <option value="wisp">wisp relay (websocket)</option>
      </select>
      <label>pulsar server ip</label>
      <input type="text" id="s-pip" value="${esc(st.pulsarHost)}">
      <label>pulsar port</label>
      <input type="text" id="s-pport" value="${esc(st.pulsarPort)}">
      <label>wisp relay url</label>
      <input type="text" id="s-wisp" value="${esc(st.wispUrl)}">
      <div class="row">
        <button class="primary" id="s-apply">apply</button>
        <button id="s-test">test tunnels</button>
      </div>
      <div class="statusline" id="s-netstatus"></div>
      <div class="statusline">
        Pulsar carries raw TCP over WebRTC DataChannels; TLS+HTTP inside the tunnel is
        libcurl.js (bundled locally, LGPL-3.0). WISP relays are the same stack over
        websockets. With “auto”, whichever answers first wins per host.
      </div>
    </div>

    <div class="set-block">
      <h2>Custom Madara sites</h2>
      <div class="statusline" style="margin:0 0 10px">hundreds of manga sites run the Madara WordPress theme — add any of them here (base URL, e.g. https://example.org).</div>
      <div id="site-list"></div>
      <div class="row">
        <input type="text" id="s-site-name" placeholder="name" style="width:160px">
        <input type="url" id="s-site-url" placeholder="https://…" style="flex:1">
        <button class="primary" id="s-site-add">add</button>
      </div>
    </div>

    <div class="set-block">
      <h2>About</h2>
      <div class="statusline" style="margin:0">
        Amalgam is a browser-native merger of four open projects: HakuNeko’s connector
        architecture, manga-tui’s reading experience, Suwayomi-Server’s local-server shape
        (library + server-side downloads), and komf’s metadata aggregation.
        Sources: MangaDex, Comick, WeebCentral, any Madara site; metadata: AniList,
        MangaUpdates. Tunnels: Pulsar (recommended) and WISP.
      </div>
    </div>`;

  $('#s-backend').value = st.backend;

  const renderSites = () => {
    const list = $('#site-list');
    list.innerHTML = '';
    for (const site of st.customSites) {
      const el = document.createElement('div');
      el.className = 'file';
      el.innerHTML = `<div class="fn">${esc(site.name)} — ${esc(site.base)}</div><button data-del="1">remove</button>`;
      el.querySelector('[data-del]').onclick = () => {
        st.customSites = st.customSites.filter(x => x.id !== site.id);
        saveSettings(); renderSites(); renderNetline();
      };
      list.appendChild(el);
    }
    if (!st.customSites.length) list.innerHTML = '<div class="muted small" style="padding:6px 0">none yet</div>';
  };
  renderSites();

  $('#s-site-add').onclick = () => {
    const name = $('#s-site-name').value.trim() || 'site' + (st.customSites.length + 1);
    let base = $('#s-site-url').value.trim();
    if (!/^https?:\/\//.test(base)) { toast('URL must start with http(s)://', 'err'); return; }
    st.customSites.push({ id: 'c' + Date.now().toString(36), name, base });
    saveSettings(); renderSites(); renderNetline();
    toast('added — it now appears in the source bar', 'ok');
  };

  $('#s-apply').onclick = () => {
    st.backend = $('#s-backend').value;
    st.pulsarHost = $('#s-pip').value.trim() || DEFAULTS.pulsarHost;
    st.pulsarPort = parseInt($('#s-pport').value, 10) || 4393;
    st.wispUrl = $('#s-wisp').value.trim() || DEFAULTS.wispUrl;
    saveSettings();
    Net.configure({ backend: st.backend, pulsarHost: st.pulsarHost, pulsarPort: st.pulsarPort, wispUrl: st.wispUrl, resetTunnel: true });
    toast('applied', 'ok');
    renderNetline();
  };

  $('#s-test').onclick = async () => {
    const out = $('#s-netstatus');
    out.textContent = 'testing…';
    const results = [];
    results.push('server proxy: ' + (await Net.warmup('server') ? '<b>ok</b>' : '<i>offline</i>'));
    results.push('pulsar: ' + (await Net.warmup('pulsar') ? '<b>ok</b>' : '<i>failed</i>'));
    results.push('wisp: ' + (await Net.warmup('wisp') ? '<b>ok</b>' : '<i>failed</i>'));
    out.innerHTML = results.join(' &nbsp;·&nbsp; ');
  };
}

// ------------------------------------------------------------------- reader --

function openReader(d, chapterIndex) {
  const R = {
    d, idx: chapterIndex,
    fit: S.settings.fit, mode: S.settings.mode, dir: S.settings.dir,
    pages: [], page: 0, loading: true,
  };
  S.reader = R;
  const reader = $('#reader');
  reader.hidden = false;
  reader.dataset.fit = R.fit;
  reader.dataset.mode = R.mode;

  $('#r-fit').value = R.fit;
  $('#r-mode').textContent = 'strip: ' + (R.mode === 'strip' ? 'on' : 'off');
  $('#r-dir').textContent = R.dir;

  const ch = d.chapters[R.idx];
  $('#r-title').textContent = d.title + ' — ' + ch.label;

  $('#r-close').onclick = closeReader;
  $('#r-fit').onchange = (e) => { R.fit = e.target.value; reader.dataset.fit = R.fit; S.settings.fit = R.fit; saveSettings(); };
  $('#r-mode').onclick = () => {
    R.mode = R.mode === 'strip' ? 'single' : 'strip';
    reader.dataset.mode = R.mode;
    $('#r-mode').textContent = 'strip: ' + (R.mode === 'strip' ? 'on' : 'off');
    S.settings.mode = R.mode; saveSettings();
    renderReaderPages();
  };
  $('#r-dir').onclick = () => {
    R.dir = R.dir === 'ltr' ? 'rtl' : 'ltr';
    $('#r-dir').textContent = R.dir;
    S.settings.dir = R.dir; saveSettings();
  };
  $('#r-prev').onclick = () => { if (R.idx > 0) { openReader(d, R.idx - 1); } else toast('first (newest) chapter', ''); };
  $('#r-next').onclick = () => { if (R.idx < d.chapters.length - 1) openReader(d, R.idx + 1); else toast('last (oldest) chapter', ''); };

  document.onkeydown = (e) => {
    if (reader.hidden) return;
    if (e.key === 'Escape') closeReader();
    if (R.mode !== 'single') return;
    const left = R.dir === 'rtl' ? 'next' : 'prev';
    const right = R.dir === 'rtl' ? 'prev' : 'next';
    if (e.key === 'ArrowLeft') readerPage(left);
    if (e.key === 'ArrowRight') readerPage(right);
  };

  loadReaderPages();
}

function closeReader() {
  $('#reader').hidden = true;
  $('#r-pages').innerHTML = '';
  document.onkeydown = null;
  S.reader = null;
  route();
}

function readerPage(which) {
  const R = S.reader;
  if (!R || R.mode !== 'single') return;
  if (which === 'next' && R.page < R.pages.length - 1) R.page++;
  if (which === 'prev' && R.page > 0) R.page--;
  renderReaderPages();
}

async function loadReaderPages() {
  const R = S.reader;
  if (!R) return;
  R.loading = true;
  R.pages = [];
  renderReaderPages();
  try {
    R.pages = await srcPages(R.d.source, R.d.chapters[R.idx].id);
  } catch (e) {
    toast('failed to load pages: ' + e.message, 'err');
  }
  R.loading = false;
  renderReaderPages();
  renderReaderPages(); // swap placeholders for imgs
}

function renderReaderPages() {
  const R = S.reader;
  if (!R) return;
  const box = $('#r-pages');
  box.innerHTML = '';
  if (!R.pages.length) {
    box.innerHTML = `<div class="r-placeholder">${R.loading ? 'loading pages…' : 'no pages'}</div>`;
    $('#r-count').textContent = '';
    return;
  }
  if (R.mode === 'single') {
    const img = document.createElement('img');
    img.alt = '';
    box.appendChild(img);
    const p = R.pages[R.page];
    Net.loadImage(p.url, p.referer).then(u => { img.src = u; }).catch(() => {
      box.innerHTML = `<div class="r-placeholder err">failed: ${esc(p.url.slice(0, 60))}</div>`;
    });
    $('#r-count').textContent = (R.page + 1) + ' / ' + R.pages.length;
    // subtle nav zones
    const prev = document.createElement('div');
    prev.className = 'small muted';
    prev.style.cssText = 'padding:6px;cursor:pointer';
    prev.textContent = '‹ prev page';
    prev.onclick = () => readerPage('prev');
    const next = document.createElement('div');
    next.className = 'small muted';
    next.style.cssText = 'padding:6px;cursor:pointer';
    next.textContent = 'next page ›';
    next.onclick = () => readerPage('next');
    box.appendChild(prev); box.appendChild(next);
  } else {
    R.pages.forEach((p, i) => {
      const ph = document.createElement('div');
      ph.className = 'r-placeholder';
      ph.textContent = (i + 1) + ' / ' + R.pages.length;
      box.appendChild(ph);
      Net.loadImage(p.url, p.referer).then(u => {
        const img = document.createElement('img');
        img.src = u; img.alt = String(i + 1);
        ph.replaceWith(img);
      }).catch(() => { ph.classList.add('err'); ph.textContent = 'page ' + (i + 1) + ' failed'; });
    });
    $('#r-count').textContent = R.pages.length + ' pages';
  }
}

// ---------------------------------------------------------------- net status -

function renderNetline() {
  const el = $('#netline');
  if (!el) return;
  const st = Net.status();
  const parts = [`mode: <b>${esc(S.settings.backend)}</b>`, `server: ${st.server ? 'yes' : 'no'}`];
  const hosts = Object.entries(st.active || {});
  if (hosts.length) parts.push('via: ' + hosts.slice(0, 3).map(([h, b]) => h.replace(/^www\./, '') + '=' + b).join(' '));
  el.innerHTML = parts.join('<br>');
}

Net.onStatus = renderNetline;

// --------------------------------------------------------------------- boot --

async function boot() {
  loadSettings();
  Net.configure({
    backend: S.settings.backend,
    pulsarHost: S.settings.pulsarHost,
    pulsarPort: S.settings.pulsarPort,
    wispUrl: S.settings.wispUrl,
  });
  try {
    const r = await fetch('/api/ping', { signal: AbortSignal.timeout(3000) });
    S.server = r.ok;
  } catch (_) { S.server = false; }
  await libLoad();
  renderNetline();
  route();
}

boot();
