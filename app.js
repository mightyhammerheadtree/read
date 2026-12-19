// Amalgam — browser app. Vanilla JS, no frameworks.
//
// Views: Search, Library, Downloads, Settings, manga detail, reader overlay.
// All source requests use browser fetch with Pulsar/WISP tunnel fallbacks.

import Net from './net.js';
import { sources, sourceCatalog, aggregateSourceDetails, loadSourcePages, streamSourcePages, search as srcSearch, metaLookup } from './connectors.js';
import { makeZip, saveBlob } from './zip.js';
import { createScope, showSnackbar } from './m3-ui.js';

const $ = (sel, el = document) => el.querySelector(sel);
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
  chapterOrder: 'desc', // desc = newest to oldest
  preferredSource: 'mangatown',
};

const S = {
  settings: JSON.parse(JSON.stringify(DEFAULTS)),
  lib: [], // reading history: one record per source/manga with chapter + page progress
  detail: null,
  reader: null,
  selectedTitle: '',
  search: { query: '', page: 1, results: [], loading: false },
};

let viewScope = createScope();
let headerScope = createScope();
let searchCardScope = null;
let searchPagerScope = null;
let readerScope = null;
let pageNavScope = null;
let progressSaveTimer = 0;

function loadSettings() {
  try { Object.assign(S.settings, JSON.parse(localStorage.getItem('amalgam') || '{}')); } catch (_) {}
  const stored = S.settings;
  S.settings = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), stored);
  // Migrate server settings and restore MangaDex as the default search source;
  // MangaTown stays first in the source picker for quick access.
  if (S.settings.backend === 'server') S.settings.backend = 'auto';
  if ((Number(stored.sourceOrderVersion) || 0) < 3 && stored.lastSource === 'mangatown') S.settings.lastSource = 'mangadex';
  S.settings.sourceOrderVersion = 3;
  S.settings.lastSource = 'mangadex';
  if (!['asc', 'desc'].includes(S.settings.chapterOrder)) S.settings.chapterOrder = 'desc';
  if (!Array.isArray(S.settings.customSites)) S.settings.customSites = [];
  const pageSources = sources(S.settings.customSites).filter(source => source.id !== 'mangadex');
  if (!pageSources.some(source => source.id === S.settings.preferredSource)) S.settings.preferredSource = 'mangatown';
}
function saveSettings() { localStorage.setItem('amalgam', JSON.stringify(S.settings)); }

function toast(msg, type = '') {
  showSnackbar(type === 'err' ? `⚠ ${msg}` : msg);
}

// ----------------------------------------------------------------- library ---

async function libLoad() {
  try { S.lib = JSON.parse(localStorage.getItem('b-manga-reading-history') || localStorage.getItem('amalgam-lib') || '[]'); }
  catch (_) { S.lib = []; }
  if (!Array.isArray(S.lib)) S.lib = [];
  S.lib = S.lib.filter(item => item && item.sourceId && item.mangaId);
}

async function libPersist() {
  localStorage.setItem('b-manga-reading-history', JSON.stringify(S.lib));
  // Keep the legacy key in sync for existing exports/bookmarks during migration.
  localStorage.setItem('amalgam-lib', JSON.stringify(S.lib));
}

function libKey(sourceId, mangaId) { return sourceId + ':' + mangaId; }
function libFind(sourceId, mangaId) { return S.lib.find(i => libKey(i.sourceId, i.mangaId) === libKey(sourceId, mangaId)) || null; }

async function libUpdate(item) {
  const now = Date.now();
  item.createdAt ||= now;
  item.updatedAt = now;
  const idx = S.lib.findIndex(x => libKey(x.sourceId, x.mangaId) === libKey(item.sourceId, item.mangaId));
  if (idx < 0) S.lib.unshift(item);
  else S.lib[idx] = { ...S.lib[idx], ...item };
  await libPersist();
}

async function libAdd(item) {
  const existing = libFind(item.sourceId, item.mangaId);
  await libUpdate({ ...existing, ...item, reads: existing?.reads || {}, progress: existing?.progress || null });
}

async function libRemove(key) {
  S.lib = S.lib.filter(x => libKey(x.sourceId, x.mangaId) !== key);
  await libPersist();
}

function saveHistoryFile() {
  const payload = { app: 'b-manga', version: 1, exportedAt: new Date().toISOString(), history: S.lib };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = href; a.download = 'b-manga-reading-history.json'; a.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
  toast(`Exported ${S.lib.length} manga`);
}

async function importHistoryFile(file) {
  const data = JSON.parse(await file.text());
  const entries = Array.isArray(data) ? data : data?.history;
  if (!Array.isArray(entries)) throw new Error('That JSON file does not contain a b-manga history.');
  let count = 0;
  for (const raw of entries) {
    if (!raw || !raw.sourceId || !raw.mangaId) continue;
    const old = libFind(raw.sourceId, raw.mangaId);
    const incoming = { ...raw, reads: { ...(old?.reads || {}), ...(raw.reads || {}) } };
    if (!old || Number(raw.updatedAt || 0) >= Number(old.updatedAt || 0)) await libUpdate(incoming);
    else if (Object.keys(incoming.reads).length !== Object.keys(old.reads || {}).length) await libUpdate({ ...old, reads: incoming.reads });
    count++;
  }
  toast(`Imported ${count} manga`);
  if (location.hash.includes('/library')) renderLibrary();
}

// ------------------------------------------------------------- source utils --

function allSources() { return sources(S.settings.customSites); }
let providerCatalog = null;
let providerCatalogVersion = '';
function allSourceProviders() {
  const version = JSON.stringify(S.settings.customSites.map(site => [site.id, site.name, site.base]));
  if (!providerCatalog || version !== providerCatalogVersion) {
    providerCatalog = sourceCatalog(S.settings.customSites);
    providerCatalogVersion = version;
  }
  return providerCatalog;
}
function sourceById(id) { return allSources().find(s => s.id === id) || null; }
function pagesForChapter(chapter) { return loadSourcePages(chapter, allSourceProviders(), S.settings.preferredSource); }
function streamPagesForChapter(chapter) { return streamSourcePages(chapter, allSourceProviders(), S.settings.preferredSource); }

async function loadImageInto(img, url) {
  if (!url) return;
  try { img.src = await Net.loadImage(url); }
  catch (_) { img.classList.add('muted'); }
}

// ------------------------------------------------------------------ router ---

const views = { search: renderSearch, library: renderLibrary, settings: renderSettings, manga: renderDetail };

function renderSidebar(active) {
  headerScope.destroy();
  headerScope = createScope();
  const nav = [
    ['search', 'Search', '⌕'], ['library', 'Reading history', '◷'],
    ['settings', 'Settings', '⚙'],
  ];
  for (const [id, label, icon] of nav) {
    const slot = $(`[data-nav-slot="${id}"]`);
    if (!slot) continue;
    slot.replaceChildren();
    headerScope.button(slot, {
      label: icon, title: label,
      variant: active === id ? 'filled' : 'text',
      size: 'm', square: true, className: `bm-sidebar-action${active === id ? ' is-active' : ''}`,
      onclick: () => { location.hash = `#/${id}`; },
    });
  }
  headerScope.button($('#history-export-slot'), { label: '↧', title: 'Export history', variant: 'text', size: 's', square: true, className: 'bm-sidebar-tool', onclick: saveHistoryFile });
  headerScope.button($('#history-import-slot'), { label: '↥', title: 'Import history', variant: 'text', size: 's', square: true, className: 'bm-sidebar-tool', onclick: () => $('#history-import')?.click() });
}

function route() {
  const hash = location.hash.replace(/^#\/?/, '') || 'search';
  const [name, a, b] = hash.split('/');
  const view = views[name] ? name : 'search';
  if (view !== 'manga') S.selectedTitle = '';
  viewScope.destroy();
  viewScope = createScope();
  readerScope?.destroy(); readerScope = null;
  pageNavScope?.destroy(); pageNavScope = null;
  renderSidebar(view);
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
  searchCardScope?.destroy();
  searchCardScope = createScope();
  searchPagerScope?.destroy();
  searchPagerScope = createScope();
  viewScope.onCleanup(() => {
    searchCardScope?.destroy();
    searchPagerScope?.destroy();
  });
  const main = $('#main');
  main.innerHTML = `
    <div class="searchbar">
      <span class="m3-search-field" id="q-field"></span>
      <span id="go-slot"></span>
    </div>
    <div class="grid" id="results"></div>
    <div class="empty" id="sempty" hidden></div>
    <div class="pager" id="spager"></div>`;

  const field = $('#q-field');
  viewScope.textField(field, { label: 'Search MangaDex', value: S.search.query, placeholder: 'Search manga' });
  const queryInput = field.querySelector('input');
  if (queryInput) { queryInput.id = 'q'; queryInput.autocomplete = 'off'; }
  const run = async (reset = true) => {
    S.search.query = queryInput?.value.trim() || '';
    if (!S.search.query) return;
    if (reset) {
      S.search.page = 1;
      S.search.results = [];
      $('#results')?.replaceChildren();
      searchCardScope?.destroy();
      searchCardScope = createScope();
    }
    await doSearch();
  };

  viewScope.button($('#go-slot'), { label: 'Search', variant: 'filled', size: 'm', onclick: () => run(true) });
  queryInput?.addEventListener('keydown', e => { if (e.key === 'Enter') run(true); });
  renderSearchResults();
}

async function doSearch() {
  S.search.loading = true;
  renderSearchResults();
  try {
    const src = sourceById('mangadex');
    S.settings.lastSource = 'mangadex';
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
  if (!searchCardScope) searchCardScope = createScope();
  for (let index = grid.childElementCount; index < S.search.results.length; index++) {
    const r = S.search.results[index];
    const card = document.createElement('article');
    card.className = 'bm-search-card';
    const host = document.createElement('span');
    card.appendChild(host);
    grid.appendChild(card);
    searchCardScope.card(host, {
      variant: 'elevated', className: 'bm-m3-result-card', ariaLabel: `${r.title} — open details`,
      html: `<div class="bm-result-poster"><img class="cov" alt="" loading="lazy"><div class="bm-result-title">${esc(r.title)}</div><span class="add-slot"></span></div>`,
      onclick: () => { S.selectedTitle = r.title; location.hash = '#/manga/mangadex/' + encodeURIComponent(r.id); },
    });
    const img = host.querySelector('img.cov');
    loadImageInto(img, r.cover);
    const inLib = !!libFind('mangadex', r.id);
    const addSlot = host.querySelector('.add-slot');
    searchCardScope.button(addSlot, {
      label: inLib ? '✓' : '+', variant: inLib ? 'outlined' : 'filled', size: 's',
      title: inLib ? 'In reading history' : 'Add to reading history',
      onclick: async event => {
        event?.stopPropagation?.();
        const src = sourceById('mangadex');
        await libAdd({ key: libKey(src.id, r.id), sourceId: src.id, sourceName: src.name, mangaId: r.id, title: r.title, cover: r.cover });
        addSlot.setAttribute('data-added', 'true');
        toast('added to reading history');
      }, className: 'bm-add-button',
    });
  }
  empty.hidden = !!S.search.results.length || !S.search.query;
  empty.textContent = S.search.loading ? 'searching…' : (S.search.query ? 'nothing found' : 'search a title to begin');
  searchPagerScope?.destroy();
  searchPagerScope = createScope();
  pager.replaceChildren();
  if (S.search.results.length) {
    const more = document.createElement('span');
    pager.appendChild(more);
    searchPagerScope.button(more, {
      label: S.search.loading ? 'Loading…' : 'Load more', variant: 'outlined', size: 'm', disabled: S.search.loading,
      onclick: () => { S.search.page++; doSearch(); },
    });
  }
}

// ------------------------------------------------------------------ detail ---

function chapterSortValue(ch) {
  if (Number.isFinite(ch.number)) return ch.number;
  const m = `${ch.label || ''} ${ch.id || ''}`.match(/(?:chapter|ch\.?|\/c)(\d+(?:\.\d+)?)/i);
  if (m) return Number(m[1]);
  const date = Date.parse(ch.date || '');
  return Number.isFinite(date) ? date / 1e12 : NaN;
}

function sortChapters(chapters) {
  const sign = S.settings.chapterOrder === 'asc' ? 1 : -1;
  return [...(chapters || [])].sort((a, b) => {
    const av = chapterSortValue(a), bv = chapterSortValue(b);
    if (Number.isFinite(av) && Number.isFinite(bv)) return sign * (av - bv);
    if (Number.isFinite(av)) return -1;
    if (Number.isFinite(bv)) return 1;
    return String(a.label || '').localeCompare(String(b.label || ''), undefined, { numeric: true }) * sign;
  });
}

function firstChapterIndex(chapters) {
  return S.settings.chapterOrder === 'asc' ? 0 : chapters.length - 1;
}

async function renderDetail(sourceId, mangaId) {
  const main = $('#main');
  const src = sourceById(sourceId);
  if (!src) { location.hash = '#/search'; return; }
  main.innerHTML = `<div class="empty">loading…</div>`;

  let d;
  try {
    d = await aggregateSourceDetails(src, mangaId, allSourceProviders(), S.selectedTitle);
    S.selectedTitle = d.title || S.selectedTitle;
  } catch (e) {
    main.innerHTML = `<div class="empty">No provider could load this manga: ${esc(e.message)}</div>`;
    return;
  }

  d.source = src;
  d.mangaId = mangaId;
  d.chapters = sortChapters(d.chapters);
  S.detail = d;

  const libItem = libFind(sourceId, mangaId);
  const inLib = !!libItem;
  const reads = (libItem && libItem.reads) || {};

  main.innerHTML = `
    <div class="row" style="margin-bottom:16px">
      <span id="back"></span><span id="toggle-lib"></span><span id="read-first"></span>
      ${libItem && libItem.progress ? '<span id="continue"></span>' : ''}<span id="meta-btn"></span>
    </div>
    <div class="detail">
      <img class="cov" alt="">
      <div>
        <h1 id="d-title"></h1>
        <div class="meta-line" id="d-meta1"></div>
        <div class="meta-line" id="d-meta2"></div>
        <div class="desc" id="d-desc"></div>
        <div class="meta-line" id="d-chapters"></div>
        <div class="chapterlist" id="chlist"></div>
      </div>
    </div>
    <h2>Metadata</h2>
    <div class="metacards" id="metacards"></div>`;

  loadImageInto($('.detail img.cov'), d.cover);
  $('#d-title').textContent = d.title;
  $('#d-meta1').textContent = [d.status, d.year].filter(Boolean).join(' · ');
  $('#d-meta2').textContent = [d.authors && d.authors.join(', '), d.genres && d.genres.join(', ')].filter(Boolean).join(' · ');
  $('#d-desc').textContent = (d.description || '').slice(0, 1200);
  $('#d-chapters').textContent = d.chapters.length + ` chapters — ${S.settings.chapterOrder === 'asc' ? 'oldest' : 'newest'} first`;
  if (!d.chapters.length) $('#chlist').innerHTML = `<div class="chapter-empty">No chapters were returned by ${esc(src.name)}. Try the MangaTown source, or check the selected relay in Settings.</div>`;

  let detailActionsScope = createScope();
  viewScope.onCleanup(() => detailActionsScope.destroy());
  const renderDetailActions = () => {
    detailActionsScope.destroy(); detailActionsScope = createScope();
    detailActionsScope.button($('#back'), { label: '‹', title: 'Back', variant: 'text', onclick: () => history.back() });
    const isSaved = !!libFind(sourceId, mangaId);
    detailActionsScope.button($('#toggle-lib'), { label: isSaved ? 'Remove from history' : 'Add to history', variant: isSaved ? 'outlined' : 'filled', onclick: toggleLibrary });
    detailActionsScope.button($('#read-first'), { label: 'Read first chapter', variant: 'filled', disabled: !d.chapters.length, onclick: () => readAt(firstChapterIndex(d.chapters)) });
    const continueSlot = $('#continue');
    if (continueSlot) detailActionsScope.button(continueSlot, { label: 'Continue reading', variant: 'outlined', onclick: continueReading });
    detailActionsScope.button($('#meta-btn'), { label: 'Info', variant: 'text', onclick: toggleMeta });
  };

  const toggleLibrary = async () => {
    if (libFind(sourceId, mangaId)) {
      await libRemove(libKey(sourceId, mangaId));
      toast('Removed from reading history');
    } else {
      await libAdd({ key: libKey(sourceId, mangaId), sourceId, sourceName: src.name, mangaId, title: d.title, cover: d.cover });
      toast('Added to reading history');
    }
    renderDetailActions();
  };

  const readAt = async (idx) => {
    const item = libFind(sourceId, mangaId) || { key: libKey(sourceId, mangaId), sourceId, sourceName: src.name, mangaId, title: d.title, cover: d.cover, reads: {} };
    item.reads = item.reads || {};
    if (!Number.isInteger(idx) || idx < 0 || idx >= d.chapters.length || !d.chapters[idx]) {
      toast(d.chapters.length ? 'chapter is no longer available' : 'no chapters available', 'err');
      return;
    }
    const chapter = d.chapters[idx];
    item.reads[`${chapter.sourceId || src.id}:${chapter.id}`] = true;
    item.progress = { sourceId: chapter.sourceId || src.id, chapterId: chapter.id, label: chapter.label, number: chapter.number, index: idx };
    await libUpdate(item);
    openReader(d, idx);
  };
  const continueReading = () => {
    const progress = libFind(sourceId, mangaId)?.progress;
    const i = d.chapters.findIndex(c => c.id === progress?.chapterId && (!progress.sourceId || c.sourceId === progress.sourceId));
    readAt(i >= 0 ? i : firstChapterIndex(d.chapters));
  };

  const toggleMeta = async () => {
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
  renderDetailActions();

  const list = $('#chlist');
  d.chapters.forEach((ch, idx) => {
    const row = document.createElement('div');
    const chapterKey = `${ch.sourceId || src.id}:${ch.id}`;
    row.className = 'chapter' + (reads[chapterKey] ? ' read' : '') + (libItem && libItem.progress && libItem.progress.chapterId === ch.id && (!libItem.progress.sourceId || libItem.progress.sourceId === ch.sourceId) ? ' current' : '');
    const host = document.createElement('span'); row.appendChild(host); list.appendChild(row);
    viewScope.card(host, {
      variant: 'filled', className: 'chapter-m3-card', ariaLabel: `${ch.label} — ${ch.sourceName || src.name}`,
      onclick: () => readAt(idx),
      html: `<div class="chapter-content"><div class="cl">${esc(ch.label)}</div><div class="cd">${esc((ch.date || '').slice(0, 10))}<span class="chapter-source">${esc(ch.sourceName || src.name)}</span></div><span class="cbz-slot"></span></div>`,
    });
    viewScope.button(host.querySelector('.cbz-slot'), {
      label: 'CBZ', title: 'Download chapter as CBZ', variant: 'text', size: 's',
      onclick: event => { event?.stopPropagation?.(); downloadChapterCBZ(d, ch); },
    });
  });
}

// ------------------------------------------------------- chapter downloads ---

async function downloadChapterCBZ(d, ch) {
  toast('fetching pages…', '');
  let list;
  try { list = await pagesForChapter(ch, d); }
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


// ------------------------------------------------------------------ library --

function renderLibrary() {
  const main = $('#main');
  main.innerHTML = `<h1>Reading history</h1><div class="grid" id="lgrid"></div><div class="empty" id="lempty"></div>`;
  const grid = $('#lgrid');
  if (!S.lib.length) {
    $('#lempty').textContent = 'Your reading history is empty. Search MangaDex and open a title to start.';
    $('#lempty').hidden = false;
    return;
  }
  for (const item of [...S.lib].sort((a, b) => (b.updatedAt || b.addedAt || 0) - (a.updatedAt || a.addedAt || 0))) {
    const article = document.createElement('article');
    article.className = 'bm-search-card';
    const host = document.createElement('span'); article.appendChild(host); grid.appendChild(article);
    const progressLabel = item.progress?.label || 'Not started';
    viewScope.card(host, {
      variant: 'elevated', className: 'bm-m3-result-card', ariaLabel: `${item.title} — resume reading`,
      onclick: () => { location.hash = '#/manga/' + encodeURIComponent(item.sourceId) + '/' + encodeURIComponent(item.mangaId); },
      html: `<div class="bm-result-poster"><img class="cov" alt="" loading="lazy"><div class="bm-result-title">${esc(item.title)}</div><div class="history-progress">${esc(progressLabel)}</div><span class="history-action-slot"></span></div>`,
    });
    loadImageInto(host.querySelector('img.cov'), item.cover);
    viewScope.button(host.querySelector('.history-action-slot'), {
      label: '×', title: 'Remove from history', variant: 'outlined', size: 's', className: 'bm-add-button',
      onclick: async event => { event?.stopPropagation?.(); await libRemove(libKey(item.sourceId, item.mangaId)); renderLibrary(); },
    });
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
      <span id="s-backend-slot"></span>
      <span id="s-chapter-order-slot"></span>
      <span id="s-preferred-source-slot"></span>
      <span id="s-pip-slot"></span><span id="s-pport-slot"></span><span id="s-wisp-slot"></span>
      <div class="row"><span id="s-apply"></span><span id="s-test"></span></div>
      <div class="statusline" id="s-netstatus"></div>
      <div class="statusline">
        Pulsar carries raw TCP over WebRTC DataChannels; TLS+HTTP inside the tunnel is
        libcurl.js (bundled locally, LGPL-3.0). WISP relays are the same stack over
        websockets. COI headers are not required by this libcurl build; Pulsar needs HTTPS and working WebRTC/UDP reachability. In auto mode, the first successful backend is remembered per host.
      </div>
    </div>

    <div class="set-block">
      <h2>Custom Madara sites</h2>
      <div class="statusline" style="margin:0 0 10px">hundreds of manga sites run the Madara WordPress theme — add any of them here (base URL, e.g. https://example.org).</div>
      <div id="site-list"></div>
      <div class="row">
        <span id="s-site-name-slot"></span><span id="s-site-url-slot"></span><span id="s-site-add"></span>
      </div>
    </div>`;

  viewScope.select($('#s-backend-slot'), {
    label: 'Network backend', value: st.backend,
    options: [
      { value: 'auto', text: 'Auto: direct → Pulsar → WISP' },
      { value: 'direct', text: 'Direct fetch only' },
      { value: 'pulsar', text: 'Pulsar tunnel' },
      { value: 'wisp', text: 'WISP relay' },
    ],
  });
  viewScope.select($('#s-chapter-order-slot'), {
    label: 'Chapter order', value: st.chapterOrder,
    options: [{ value: 'desc', text: 'Newest to oldest' }, { value: 'asc', text: 'Oldest to newest' }],
    onchange: value => { st.chapterOrder = value; saveSettings(); toast('Chapter order saved'); },
  });
  viewScope.select($('#s-preferred-source-slot'), {
    label: 'Preferred page source', value: st.preferredSource,
    options: allSources().filter(source => source.id !== 'mangadex').map(source => ({ value: source.id, text: source.name })),
    onchange: value => { st.preferredSource = value; saveSettings(); toast(`Page source preference set to ${sourceById(value)?.name || value}`); },
  });
  viewScope.textField($('#s-pip-slot'), { label: 'Pulsar server IP', value: st.pulsarHost });
  viewScope.textField($('#s-pport-slot'), { label: 'Pulsar port', value: String(st.pulsarPort) });
  viewScope.textField($('#s-wisp-slot'), { label: 'WISP relay URL', value: st.wispUrl });
  viewScope.textField($('#s-site-name-slot'), { label: 'Site name', placeholder: 'Name' });
  viewScope.textField($('#s-site-url-slot'), { label: 'Madara site URL', placeholder: 'https://example.org' });
  const backendInput = $('#s-backend-slot select');
  const pipInput = $('#s-pip-slot input');
  const portInput = $('#s-pport-slot input');
  const wispInput = $('#s-wisp-slot input');
  const siteNameInput = $('#s-site-name-slot input');
  const siteUrlInput = $('#s-site-url-slot input');
  viewScope.button($('#s-apply'), { label: 'Apply', variant: 'filled', size: 'm', onclick: () => {
    st.backend = backendInput.value;
    st.pulsarHost = pipInput.value.trim() || DEFAULTS.pulsarHost;
    st.pulsarPort = parseInt(portInput.value, 10) || 4393;
    st.wispUrl = wispInput.value.trim() || DEFAULTS.wispUrl;
    saveSettings();
    Net.configure({ backend: st.backend, pulsarHost: st.pulsarHost, pulsarPort: st.pulsarPort, wispUrl: st.wispUrl, resetTunnel: true });
    toast('Network settings applied');
  } });
  viewScope.button($('#s-test'), { label: 'Test tunnels', variant: 'outlined', size: 'm', onclick: async () => {
    const out = $('#s-netstatus');
    out.textContent = 'Testing tunnels…';
    const results = [];
    results.push('Pulsar: ' + (await Net.warmup('pulsar') ? 'connected' : `failed — ${Net._testErrors?.pulsar || 'unknown error'}`));
    results.push('WISP: ' + (await Net.warmup('wisp') ? 'connected' : `failed — ${Net._testErrors?.wisp || 'unknown error'}`));
    out.textContent = results.join(' · ');
  } });
  viewScope.button($('#s-site-add'), { label: 'Add', variant: 'filled', size: 'm', onclick: () => {
    const name = siteNameInput.value.trim() || 'site' + (st.customSites.length + 1);
    const base = siteUrlInput.value.trim();
    let parsed;
    try { parsed = new URL(base); } catch {}
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) { toast('Enter a valid HTTP(S) URL', 'err'); return; }
    st.customSites.push({ id: 'c' + Date.now().toString(36), name, base });
    saveSettings(); renderSites(); toast('Added site');
  } });

  let siteActionsScope = createScope();
  viewScope.onCleanup(() => siteActionsScope.destroy());
  const renderSites = () => {
    siteActionsScope.destroy(); siteActionsScope = createScope();
    const list = $('#site-list');
    list.innerHTML = '';
    for (const site of st.customSites) {
      const el = document.createElement('div');
      el.className = 'file';
      el.innerHTML = `<div class="fn">${esc(site.name)} — ${esc(site.base)}</div><span class="delete-slot"></span>`;
      list.appendChild(el);
      siteActionsScope.button(el.querySelector('.delete-slot'), {
        label: 'Remove', variant: 'text', size: 's', onclick: () => {
          st.customSites = st.customSites.filter(x => x.id !== site.id);
          saveSettings(); renderSites();
        },
      });
    }
    if (!st.customSites.length) list.innerHTML = '<div class="muted small" style="padding:6px 0">No custom sites yet</div>';
  };
  renderSites();


}

// ------------------------------------------------------------------- reader --

function renderReaderControls(d, R) {
  readerScope?.destroy();
  readerScope = createScope();
  readerScope.select($('#r-fit-slot'), {
    label: 'Fit', value: R.fit,
    options: [{ value: 'width', text: 'Fit width' }, { value: 'height', text: 'Fit height' }, { value: 'original', text: 'Original size' }],
    onchange: value => { R.fit = value; $('#reader').dataset.fit = value; S.settings.fit = value; saveSettings(); },
  });
  readerScope.button($('#r-close'), { label: '×', title: 'Close reader', variant: 'text', square: true, onclick: closeReader });
  readerScope.button($('#r-mode'), { label: R.mode === 'strip' ? '▤' : '▣', title: R.mode === 'strip' ? 'Switch to single-page view' : 'Switch to scrolling view', variant: 'text', square: true, onclick: () => {
    R.mode = R.mode === 'strip' ? 'single' : 'strip';
    $('#reader').dataset.mode = R.mode; S.settings.mode = R.mode; saveSettings();
    renderReaderPages(); renderReaderControls(d, R);
  } });
  readerScope.button($('#r-dir'), { label: R.dir === 'rtl' ? '⇠' : '⇢', title: 'Toggle reading direction', variant: 'text', square: true, onclick: () => {
    R.dir = R.dir === 'ltr' ? 'rtl' : 'ltr'; S.settings.dir = R.dir; saveSettings(); renderReaderControls(d, R);
  } });
  readerScope.button($('#r-prev'), { label: '‹', title: 'Previous chapter', variant: 'text', square: true, onclick: () => {
    if (R.idx > 0) openReader(d, R.idx - 1);
    else toast(S.settings.chapterOrder === 'asc' ? 'first (oldest) chapter' : 'first (newest) chapter');
  } });
  readerScope.button($('#r-next'), { label: '›', title: 'Next chapter', variant: 'text', square: true, onclick: () => {
    if (R.idx < d.chapters.length - 1) openReader(d, R.idx + 1);
    else toast(S.settings.chapterOrder === 'asc' ? 'last (newest) chapter' : 'last (oldest) chapter');
  } });
}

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

  const ch = d.chapters[R.idx];
  $('#r-title').textContent = d.title + ' — ' + ch.label;
  renderReaderControls(d, R);
  const mangaId = d.mangaId || d.id;
  const saved = libFind(d.source.id, mangaId);
  if (saved?.progress && saved.progress.chapterId === ch.id && (!saved.progress.sourceId || saved.progress.sourceId === ch.sourceId)) R.page = Math.max(0, Number(saved.progress.page) || 0);
  if (saved) {
    saved.progress = { sourceId: ch.sourceId || d.source.id, chapterId: ch.id, label: ch.label, page: R.page || 0, pageCount: R.pages.length || 0 };
    saved.title = d.title; saved.cover = d.cover;
    libUpdate(saved).catch(() => {});
  } else {
    libAdd({ sourceId: d.source.id, sourceName: d.source.name, mangaId, title: d.title, cover: d.cover,
      progress: { sourceId: ch.sourceId || d.source.id, chapterId: ch.id, label: ch.label, page: 0, pageCount: 0 }, reads: {} }).catch(() => {});
  }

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
  readerScope?.destroy(); readerScope = null;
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
  const mangaId = R.d.mangaId || R.d.id;
  const item = libFind(R.d.source.id, mangaId);
  if (item) {
    const ch = R.d.chapters[R.idx];
    item.progress = { sourceId: ch.sourceId || R.d.source.id, chapterId: ch.id, label: ch.label, page: R.page, pageCount: R.pages.length };
    clearTimeout(progressSaveTimer);
    progressSaveTimer = setTimeout(() => libUpdate(item).catch(() => {}), 180);
  }
  renderReaderPages();
}

async function loadReaderPages() {
  const R = S.reader;
  if (!R) return;
  R.loading = true;
  R.pages = [];
  R.error = '';
  renderReaderPages();
  try {
    for await (const page of streamPagesForChapter(R.d.chapters[R.idx])) {
      if (S.reader !== R) return;
      R.pages.push(page);
      renderReaderPages();
    }
    if (!R.pages.length) throw new Error('the source returned no page images');
  } catch (e) {
    R.error = e.message || String(e);
    toast('failed to load pages: ' + R.error, 'err');
  }
  R.loading = false;
  renderReaderPages();
}

function renderReaderPages() {
  const R = S.reader;
  if (!R) return;
  const box = $('#r-pages');
  pageNavScope?.destroy(); pageNavScope = createScope();
  box.innerHTML = '';
  if (!R.pages.length) {
    box.innerHTML = `<div class="r-placeholder ${R.error ? 'err' : ''}">${R.loading ? 'loading pages…' : esc(R.error || 'no pages found')}</div>`;
    $('#r-count').textContent = '';
    return;
  }
  if (R.mode === 'single') {
    const img = document.createElement('img');
    img.alt = '';
    box.appendChild(img);
    const p = R.pages[R.page];
    Net.loadImage(p.url, p.referer).then(u => { if (S.reader === R) img.src = u; }).catch(e => {
      if (S.reader === R) box.innerHTML = `<div class="r-placeholder err">failed: ${esc(e.message || p.url.slice(0, 60))}</div>`;
    });
    $('#r-count').textContent = (R.page + 1) + ' / ' + R.pages.length;
    // subtle nav zones
    const prev = document.createElement('span'), next = document.createElement('span');
    box.appendChild(prev); box.appendChild(next);
    pageNavScope.button(prev, { label: '‹ Previous page', variant: 'text', onclick: () => readerPage('prev') });
    pageNavScope.button(next, { label: 'Next page ›', variant: 'text', onclick: () => readerPage('next') });
  } else {
    const placeholders = R.pages.map((p, i) => {
      const ph = document.createElement('div');
      ph.className = 'r-placeholder';
      ph.textContent = (i + 1) + ' / ' + R.pages.length;
      box.appendChild(ph);
      return ph;
    });
    $('#r-count').textContent = R.pages.length + ' pages';
    // Bound concurrent tunnel streams instead of opening dozens of sockets at
    // once; this is especially important for multi-page MangaDex chapters.
    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, R.pages.length) }, async () => {
      while (cursor < R.pages.length && S.reader === R) {
        const i = cursor++;
        const p = R.pages[i], ph = placeholders[i];
        try {
          let blobUrl;
          for (let attempt = 0; attempt < 2; attempt++) {
            try { blobUrl = await Net.loadImage(p.url, p.referer); break; }
            catch (error) {
              if (attempt) throw error;
              await new Promise(resolve => setTimeout(resolve, 600));
            }
          }
          if (S.reader !== R) return;
          const img = document.createElement('img');
          img.src = blobUrl; img.alt = String(i + 1); img.loading = 'lazy';
          ph.replaceWith(img);
        } catch (error) {
          if (S.reader === R) { ph.classList.add('err'); ph.textContent = `page ${i + 1} failed — ${error.message || 'network error'}`; }
        }
      }
    });
    Promise.all(workers);
  }
}

// --------------------------------------------------------------------- boot --

function initHeader() {
  $('#history-import')?.addEventListener('change', async e => {
    const file = e.target.files?.[0]; if (!file) return;
    try { await importHistoryFile(file); } catch (error) { toast(error.message || 'Import failed', 'err'); }
    e.target.value = '';
  });
}

async function boot() {
  initHeader();
  loadSettings();
  Net.configure({
    backend: S.settings.backend,
    pulsarHost: S.settings.pulsarHost,
    pulsarPort: S.settings.pulsarPort,
    wispUrl: S.settings.wispUrl,
  });
  await libLoad();
  route();
}

boot();
