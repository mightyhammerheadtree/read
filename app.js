// Amalgam — browser app. Vanilla JS, no frameworks.
//
// Views: Search, Library, Downloads, Settings, manga detail, reader overlay.
// All source requests use browser fetch with Pulsar/WISP tunnel fallbacks.

import Net from './net.js';
import { sources, search as srcSearch, details as srcDetails, pages as srcPages, metaLookup } from './connectors.js';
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
};

const S = {
  settings: JSON.parse(JSON.stringify(DEFAULTS)),
  lib: [], // reading history: one record per source/manga with chapter + page progress
  detail: null,
  reader: null,
  search: { query: '', page: 1, results: [], loading: false },
};

let viewScope = createScope();
let headerScope = createScope();
let searchCardScope = null;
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
function sourceById(id) { return allSources().find(s => s.id === id) || null; }

async function loadImageInto(img, url) {
  if (!url) return;
  try { img.src = await Net.loadImage(url); }
  catch (_) { img.classList.add('muted'); }
}

// ------------------------------------------------------------------ router ---

const views = { search: renderSearch, library: renderLibrary, downloads: renderDownloads, settings: renderSettings, manga: renderDetail };

function renderSidebar(active) {
  headerScope.destroy();
  headerScope = createScope();
  const nav = [
    ['search', 'Search', '⌕'], ['library', 'Reading history', '◷'],
    ['downloads', 'Downloads', '⇩'], ['settings', 'Settings', '⚙'],
  ];
  for (const [id, label, icon] of nav) {
    const slot = $(`[data-nav-slot="${id}"]`);
    if (!slot) continue;
    slot.replaceChildren();
    headerScope.button(slot, {
      label: `${icon}  ${label}`,
      variant: active === id ? 'filled' : 'text',
      size: 'm', className: `bm-sidebar-action${active === id ? ' is-active' : ''}`,
      onclick: () => { location.hash = `#/${id}`; },
    });
  }
  headerScope.button($('#history-export-slot'), { label: 'Export history', variant: 'text', size: 's', className: 'bm-sidebar-tool', onclick: saveHistoryFile });
  headerScope.button($('#history-import-slot'), { label: 'Import history', variant: 'text', size: 's', className: 'bm-sidebar-tool', onclick: () => $('#history-import')?.click() });
}

function route() {
  const hash = location.hash.replace(/^#\/?/, '') || 'search';
  const [name, a, b] = hash.split('/');
  const view = views[name] ? name : 'search';
  viewScope.destroy();
  viewScope = createScope();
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
  viewScope.onCleanup(() => searchCardScope?.destroy());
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
    if (reset) { S.search.page = 1; S.search.results = []; }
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
  searchCardScope?.destroy();
  searchCardScope = createScope();
  grid.innerHTML = '';
  for (const r of S.search.results) {
    const card = document.createElement('article');
    card.className = 'bm-search-card';
    const host = document.createElement('span');
    card.appendChild(host);
    grid.appendChild(card);
    searchCardScope.card(host, {
      variant: 'elevated', className: 'bm-m3-result-card', ariaLabel: `${r.title} — open details`,
      html: `<div class="bm-result-poster"><img class="cov" alt="" loading="lazy"><div class="bm-result-title">${esc(r.title)}</div><span class="add-slot"></span></div>`,
      onclick: () => { location.hash = '#/manga/mangadex/' + encodeURIComponent(r.id); },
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
  pager.innerHTML = '';
  if (S.search.results.length) {
    const more = document.createElement('span');
    pager.appendChild(more);
    viewScope.button(more, {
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

function titleKey(title) { return String(title || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, ''); }

async function gatherAllChapters(primary, mangaId, title) {
  const collected = (primary.chapters || []).map(ch => ({ ...ch, sourceId: primary.source.id, sourceName: primary.source.name }));
  const seenSources = new Set([primary.source.id]);
  const others = allSources().filter(source => source.id !== primary.source.id);
  await Promise.all(others.map(async source => {
    try {
      const matches = await srcSearch(source, title, 1);
      const key = titleKey(title);
      const candidate = matches.find(m => titleKey(m.title) === key) || matches.find(m => {
        const mk = titleKey(m.title); return mk.length > 5 && key.length > 5 && (mk.includes(key) || key.includes(mk));
      });
      if (!candidate) return;
      const detail = await srcDetails(source, candidate.id);
      if (titleKey(detail.title) !== key && !titleKey(detail.title).includes(key) && !key.includes(titleKey(detail.title))) return;
      for (const chapter of detail.chapters || []) collected.push({ ...chapter, sourceId: source.id, sourceName: source.name });
      seenSources.add(source.id);
    } catch (err) { console.debug('Could not collect chapters from ' + source.name, err); }
  }));
  const deduped = [];
  const keys = new Set();
  for (const chapter of collected) {
    const k = chapter.sourceId + ':' + chapter.id;
    if (keys.has(k)) continue;
    keys.add(k); deduped.push(chapter);
  }
  const grouped = new Map();
  for (const chapter of deduped) {
    const number = Number.isFinite(chapter.number) ? `n:${chapter.number}` : `u:${titleKey(chapter.label)}:${chapter.sourceId}`;
    const existing = grouped.get(number);
    if (!existing) grouped.set(number, { ...chapter, alternates: [{ sourceId: chapter.sourceId, sourceName: chapter.sourceName, id: chapter.id }], sourceNames: [chapter.sourceName] });
    else {
      existing.alternates.push({ sourceId: chapter.sourceId, sourceName: chapter.sourceName, id: chapter.id });
      if (!existing.sourceNames.includes(chapter.sourceName)) existing.sourceNames.push(chapter.sourceName);
    }
  }
  return [...grouped.values()].map(ch => ({ ...ch, sourceName: ch.sourceNames.join(' * ') }));
}

async function pagesForChapter(chapter, detail) {
  const variants = chapter.alternates?.length ? chapter.alternates : [{ sourceId: chapter.sourceId || detail.source.id, id: chapter.id }];
  let lastError;
  for (const variant of variants) {
    const source = sourceById(variant.sourceId) || detail.source;
    try { return await srcPages(source, variant.id); }
    catch (error) { lastError = error; console.warn(`${source.name} chapter failed; trying another source`, error); }
  }
  throw lastError || new Error('No source has pages for this chapter');
}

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
  try { d.chapters = await gatherAllChapters(d, mangaId, d.title); }
  catch (e) { console.warn('Cross-source chapter aggregation failed', e); }
  d.chapters = sortChapters(d.chapters);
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
  $('#d-chapters').textContent = d.chapters.length + ` chapters — ${S.settings.chapterOrder === 'asc' ? 'oldest' : 'newest'} first`;
  $('#read-first').disabled = !d.chapters.length;
  if (!d.chapters.length) $('#chlist').innerHTML = `<div class="chapter-empty">No chapters were returned by ${esc(src.name)}. Try the MangaTown source, or check the selected relay in Settings.</div>`;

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
    const chapter = d.chapters[idx];
    item.reads[`${chapter.sourceId || src.id}:${chapter.id}`] = true;
    item.progress = { sourceId: chapter.sourceId || src.id, chapterId: chapter.id, label: chapter.label, number: chapter.number, index: idx };
    await libUpdate(item);
    openReader(d, idx);
  };
  $('#read-first').onclick = () => readAt(firstChapterIndex(d.chapters));
  const cont = $('#continue');
  if (cont) cont.onclick = () => { const i = d.chapters.findIndex(c => c.id === libItem.progress.chapterId && (!libItem.progress.sourceId || c.sourceId === libItem.progress.sourceId)); readAt(i >= 0 ? i : firstChapterIndex(d.chapters)); };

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

  const list = $('#chlist');
  d.chapters.forEach((ch, idx) => {
    const row = document.createElement('div');
    const chapterKey = `${ch.sourceId || src.id}:${ch.id}`;
    row.className = 'chapter' + (reads[chapterKey] ? ' read' : '') + (libItem && libItem.progress && libItem.progress.chapterId === ch.id && (!libItem.progress.sourceId || libItem.progress.sourceId === ch.sourceId) ? ' current' : '');
    row.innerHTML = `<div class="cl">${esc(ch.label)}</div><div class="cd">${esc((ch.date || '').slice(0, 10))}<span class="chapter-source">${esc(ch.sourceName || src.name)}</span></div>
      <div class="btns"><button title="download CBZ in browser" data-dl="cbz">cbz</button></div>`;
    row.onclick = (e) => { if (e.target.dataset.dl) return; readAt(idx); };
    row.querySelector('[data-dl="cbz"]').onclick = () => downloadChapterCBZ(d, ch);
    list.appendChild(row);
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
  main.innerHTML = `<h1>Reading history</h1><div class="history-actions"><button id="history-export">Export JSON</button><button id="history-import-trigger">Import JSON</button></div><div class="grid" id="lgrid"></div><div class="empty" id="lempty"></div>`;
  $('#history-export').onclick = saveHistoryFile;
  $('#history-import-trigger').onclick = () => $('#history-import')?.click();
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
          const i = S.detail.chapters.findIndex(c => c.id === item.progress.chapterId && (!item.progress.sourceId || c.sourceId === item.progress.sourceId));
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

function renderDownloads() {
  $('#main').innerHTML = `<h1>Downloads</h1>
    <div class="empty">Downloads are created in your browser. Open a manga, then use the <b>cbz</b> button beside a chapter to save it as an archive. Nothing is sent to or stored on a server.</div>`;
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
        <option value="auto">auto (direct → pulsar → wisp)</option>
        <option value="direct">direct fetch only (CORS-friendly APIs)</option>
        <option value="pulsar">pulsar tunnel (WebRTC)</option>
        <option value="wisp">wisp relay (websocket)</option>
      </select>
      <label>chapter order</label>
      <select id="s-chapter-order">
        <option value="desc">newest to oldest</option>
        <option value="asc">oldest to newest</option>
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
        websockets. COI headers are not required by this libcurl build; Pulsar needs HTTPS and working WebRTC/UDP reachability. In auto mode, the first successful backend is remembered per host.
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
        architecture, manga-tui’s reading experience, browser-local library and downloads,
        and komf’s metadata aggregation.
        Sources: MangaTown, MangaDex, Comick, WeebCentral, any Madara site; metadata: AniList,
        MangaUpdates. Tunnels: Pulsar (recommended) and WISP.
      </div>
    </div>`;

  $('#s-backend').value = st.backend;
  $('#s-chapter-order').value = st.chapterOrder;
  $('#s-chapter-order').onchange = () => {
    st.chapterOrder = $('#s-chapter-order').value;
    saveSettings();
    toast('chapter order saved; reopen a manga to apply it', 'ok');
  };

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
    results.push('pulsar: ' + (await Net.warmup('pulsar') ? '<b>ok</b>' : '<i>failed — ' + esc(Net._testErrors?.pulsar || 'unknown error') + '</i>'));
    results.push('wisp: ' + (await Net.warmup('wisp') ? '<b>ok</b>' : '<i>failed — ' + esc(Net._testErrors?.wisp || 'unknown error') + '</i>'));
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
  $('#r-prev').onclick = () => {
    if (R.idx > 0) openReader(d, R.idx - 1);
    else toast(S.settings.chapterOrder === 'asc' ? 'first (oldest) chapter' : 'first (newest) chapter', '');
  };
  $('#r-next').onclick = () => {
    if (R.idx < d.chapters.length - 1) openReader(d, R.idx + 1);
    else toast(S.settings.chapterOrder === 'asc' ? 'last (newest) chapter' : 'last (oldest) chapter', '');
  };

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
    R.pages = await pagesForChapter(R.d.chapters[R.idx], R.d);
    if (!Array.isArray(R.pages) || !R.pages.length) throw new Error('the source returned no page images');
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

// ---------------------------------------------------------------- net status -

function renderNetline() {
  const el = $('#netline');
  if (!el) return;
  const st = Net.status();
  const parts = [`mode: <b>${esc(S.settings.backend)}</b>`];
  const hosts = Object.entries(st.active || {});
  if (hosts.length) parts.push('via: ' + hosts.slice(0, 3).map(([h, b]) => h.replace(/^www\./, '') + '=' + b).join(' '));
  el.innerHTML = parts.join('<br>');
}

Net.onStatus = renderNetline;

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
  renderNetline();
  route();
}

boot();
