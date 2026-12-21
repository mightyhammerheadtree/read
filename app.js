// Amalgam — browser app. Vanilla JS, no frameworks.
//
// Views: Search, Settings, manga detail, reader overlay.
// All source requests use the configured Pulsar/WISP tunnel strategy.

import Net from './net.js';
import { sources, sourceCatalog, aggregateSourceDetails, loadSourcePages, streamSourcePages, searchAll, search as searchSource, metaLookup } from './connectors.js';
import { saveBlob } from './zip.js';
import { makePdf } from './pdf.js';
import { createScope, showSnackbar } from './m3-ui.js';
import * as M3 from './assets/m3svelte.js';

const $ = (sel, el = document) => el.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ------------------------------------------------------------------ state ----

const DEFAULTS = {
  backend: 'auto',
  pulsarHost: '216.250.119.217',
  pulsarPort: 4393,
  wispUrl: 'wss://truffled.lol/wisp/',
  customSites: [],   // {id, name, base}
  fit: 'width',
  chapterOrder: 'desc', // desc = newest to oldest
};

const LAST_MANGA_TITLE_KEY = 'b-manga-last-manga-title';
const DEFAULT_PAGE_TITLE = 'b-manga — manga search & reading';
function setPageTitle(title, chapter = '') {
  const mangaTitle = String(title || '').trim();
  if (!mangaTitle) return;
  try { localStorage.setItem(LAST_MANGA_TITLE_KEY, mangaTitle); } catch {}
  document.title = chapter ? `${mangaTitle} - ${chapter}` : mangaTitle;
}
const S = {
  settings: JSON.parse(JSON.stringify(DEFAULTS)),
  history: {},
  detail: null,
  reader: null,
  selectedTitle: '',
  selectedSourceItems: null,
  search: { query: '', page: 1, results: [], loading: false },
};

let viewScope = createScope();
let headerScope = createScope();
let settingsScope = null;
let searchCardScope = null;
let searchPagerScope = null;
let readerScope = null;
let readerReturnCallback = null;

function loadSettings() {
  try { Object.assign(S.settings, JSON.parse(localStorage.getItem('amalgam') || '{}')); } catch (_) {}
  const stored = S.settings;
  delete stored.preferredSource;
  delete stored.mode; delete stored.dir;
  S.settings = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), stored);
  if (S.settings.backend === 'server' || S.settings.backend === 'direct') S.settings.backend = 'auto';
  if (!['asc', 'desc'].includes(S.settings.chapterOrder)) S.settings.chapterOrder = 'desc';
  if (!Array.isArray(S.settings.customSites)) S.settings.customSites = [];
  try { localStorage.setItem('amalgam', JSON.stringify(S.settings)); } catch {}
}
function saveSettings() { localStorage.setItem('amalgam', JSON.stringify(S.settings)); }
const historyKey = (sourceId, mangaId) => `${sourceId}:${mangaId}`;
function loadHistory() {
  const normalize = item => ({ ...item, cover: /^https?:\/\/uploads\./i.test(item.cover || '') ? null : item.cover, chapterId: item.chapterId || item.progress?.chapterId, chapterSourceId: item.chapterSourceId || item.progress?.sourceId, chapterLabel: item.chapterLabel || item.progress?.label, page: item.page ?? item.progress?.page ?? 0, pageCount: item.pageCount ?? item.progress?.pageCount ?? 0 });
  try { const data = JSON.parse(localStorage.getItem('b-manga-reading-history') || '{}'); S.history = Array.isArray(data) ? Object.fromEntries(data.filter(item => item?.sourceId && item?.mangaId).map(item => [historyKey(item.sourceId, item.mangaId), normalize(item)])) : data && typeof data === 'object' ? data : {}; }
  catch { S.history = {}; }
  S.history = Object.fromEntries(Object.entries(S.history).filter(([, item]) => item?.sourceId && item?.mangaId).map(([key, item]) => [key, normalize(item)]));
  try { localStorage.setItem('b-manga-reading-history', JSON.stringify(S.history)); } catch {}
}
function saveHistory(d, chapter, page = 0, pageCount = 0) {
  const key = historyKey(d.source.id, d.mangaId || d.id);
  S.history[key] = { ...S.history[key], sourceId: d.source.id, sourceName: d.source.name, mangaId: d.mangaId || d.id, title: d.title, cover: d.cover, chapterId: chapter.id, chapterSourceId: chapter.sourceId || d.source.id, chapterLabel: chapter.label, page, pageCount, updatedAt: Date.now() };
  const recent = Object.entries(S.history).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)).slice(0, 100);
  S.history = Object.fromEntries(recent);
  try { localStorage.setItem('b-manga-reading-history', JSON.stringify(S.history)); } catch {}
}

function toast(msg, type = '') {
  showSnackbar(type === 'err' ? `⚠ ${msg}` : msg);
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
function searchableSources() { return allSourceProviders().filter(source => source.searchable || source.adapter.searchable); }
function searchableSourceCount() { return searchableSources().length; }
function sourceLevel(count, total) {
  const ratio = total ? count / total : 0;
  return count >= total ? 'high' : ratio < 0.5 ? 'low' : 'medium';
}
function sourceHue(count, total) {
  return total > 1 ? Math.round(120 * (count - 1) / (total - 1)) : 0;
}
function pagesForChapter(chapter) { return loadSourcePages(chapter, allSourceProviders()); }
function streamPagesForChapter(chapter, onProgress) { return streamSourcePages(chapter, allSourceProviders(), onProgress); }

async function loadImageInto(img, urls) {
  for (const url of [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean))]) {
    try { img.src = await Net.loadImage(url); img.classList.remove('muted'); return true; } catch {}
  }
  img.classList.add('muted');
  return false;
}

// ------------------------------------------------------------------ router ---

function renderHeader() {
  headerScope.destroy(); headerScope = createScope();
  headerScope.button($('#brand-slot'), { label: 'b', title: 'Settings', variant: 'filled', square: true, className: 'bm-brand', onclick: () => { if (!$('#reader').hidden) closeReader(); else setSettingsOpen($('#settings-drawer').hidden); } });
  $('#settings-backdrop').onclick = () => setSettingsOpen(false);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') setSettingsOpen(false); });
}

function setSettingsOpen(open) {
  $('#settings-drawer').hidden = !open;
  $('#settings-backdrop').hidden = !open;
  if (open) renderSettings();
  else { settingsScope?.destroy(); settingsScope = null; $('#settings-content').replaceChildren(); }
}

function route() {
  const [name, a, b] = (location.hash.replace(/^#\/?/, '') || 'search').split('/');
  const isDetail = name === 'manga';
  try { document.title = localStorage.getItem(LAST_MANGA_TITLE_KEY) || DEFAULT_PAGE_TITLE; }
  catch { document.title = DEFAULT_PAGE_TITLE; }
  setSettingsOpen(name === 'settings');
  if (!isDetail) { S.selectedTitle = ''; S.selectedSourceItems = null; }
  viewScope.destroy(); viewScope = createScope();
  searchCardScope?.destroy(); searchCardScope = null;
  searchPagerScope?.destroy(); searchPagerScope = null;
  readerScope?.destroy(); readerScope = null;
  $('#reader').hidden = true;
  $('#reader-nav').hidden = true;
  $('#main').hidden = false;
  $('.bm-topbar').classList.remove('reader-active');
  if (isDetail) renderDetail(decodeURIComponent(a || ''), decodeURIComponent(b || ''));
  else renderSearch();
}

window.addEventListener('hashchange', route);

// ------------------------------------------------------------------ search ---

async function renderSearch() {
  $('#main').classList.remove('detail-page');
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
    <section class="recent-section"><h2>Recently viewed</h2><div class="grid" id="recent-grid"></div><div class="empty" id="recent-empty" hidden></div></section>
    <div class="grid" id="results"></div>
    <div class="empty" id="sempty" hidden></div>
    <div class="pager" id="spager"></div>`;

  const field = $('#q-field');
  viewScope.textField(field, { label: 'Search manga', value: S.search.query, placeholder: 'Search manga' });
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
  renderRecentlyViewed();
  renderSearchResults();
}

async function doSearch() {
  S.search.loading = true;
  renderSearchResults();
  try {
    const results = await searchAll(S.search.query, S.search.page, allSourceProviders());
    const titleKey = title => String(title || '').normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    for (const result of results) {
      const duplicate = S.search.results.find(item => item.sourceId === result.sourceId && item.id === result.id);
      if (duplicate) continue;
      const sameTitle = S.search.results.find(item => titleKey(item.title) === titleKey(result.title) && !item.sourceIds.includes(result.sourceId));
      if (sameTitle) {
        sameTitle.sourceIds.push(...result.sourceIds.filter(id => !sameTitle.sourceIds.includes(id)));
        sameTitle.sourceNames.push(...result.sourceNames.filter(name => !sameTitle.sourceNames.includes(name)));
        sameTitle.sourceItems = { ...(sameTitle.sourceItems || {}), ...(result.sourceItems || {}) };
        sameTitle.cover ||= result.cover;
        sameTitle.coverCandidates = [...new Set([...(sameTitle.coverCandidates || []), ...(result.coverCandidates || []), result.cover].filter(Boolean))];
        const index = S.search.results.indexOf(sameTitle);
        const badge = $('#results')?.children[index]?.querySelector('.source-count');
        if (badge) {
          badge.textContent = sameTitle.sourceIds.length;
          badge.dataset.level = sourceLevel(sameTitle.sourceIds.length, searchableSourceCount());
          badge.style.setProperty('--source-hue', sourceHue(sameTitle.sourceIds.length, searchableSourceCount()));
          badge.title = `Found on ${sameTitle.sourceNames.join(', ')}`;
          badge.setAttribute('aria-label', `Found on ${sameTitle.sourceIds.length} sources`);
        }
      } else S.search.results.push(result);
    }
    if (!results.length) toast('no results', '');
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
      html: `<div class="bm-result-poster"><div class="bm-poster-image"><img class="cov" alt="" loading="lazy"><span class="source-count" data-level="${sourceLevel(r.sourceIds.length, searchableSourceCount())}" style="--source-hue:${sourceHue(r.sourceIds.length, searchableSourceCount())}" title="Found on ${esc(r.sourceNames.join(', '))}" aria-label="Found on ${r.sourceIds.length} sources">${r.sourceIds.length}</span></div><div class="bm-result-title">${esc(r.title)}</div></div>`,
      onclick: () => {
        S.selectedTitle = r.title;
        setPageTitle(r.title);
        S.selectedSourceItems = r.sourceItems || {};
        location.hash = '#/manga/' + encodeURIComponent(r.sourceId) + '/' + encodeURIComponent(r.id);
      },
    });
    const img = host.querySelector('img.cov');
    loadImageInto(img, r.coverCandidates?.length ? r.coverCandidates : r.cover);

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
  main.classList.add('detail-page');
  let src = sourceById(sourceId);
  if (!src) { location.hash = '#/search'; return; }
  main.innerHTML = `<div class="empty">loading…</div>`;

  let d;
  try {
    d = await aggregateSourceDetails(src, mangaId, allSourceProviders(), S.selectedTitle);
    S.selectedTitle = d.title || S.selectedTitle;
    setPageTitle(S.selectedTitle);
  } catch (e) {
    main.innerHTML = `<div class="empty">No provider could load this manga: ${esc(e.message)}</div>`;
    return;
  }

  d.source = src;
  d.mangaId = mangaId;
  d.chapters = sortChapters(d.chapters);
  S.detail = d;
  let historyItem = S.history[historyKey(sourceId, mangaId)];

  main.innerHTML = `
    <div class="row detail-back-row"><span id="back"></span></div>
    <section class="detail">
      <div class="detail-media">
        <img class="cov" alt="">
        <div class="continue-reading-action"><span id="continue"></span></div>
      </div>
      <div class="detail-copy">
        <h1 id="d-title"></h1>
        <div class="meta-line" id="d-meta1"></div>
        <div class="meta-line" id="d-meta2"></div>
        <div class="desc" id="d-desc"></div>
        <section class="detail-chapters">
          <div class="meta-line" id="d-chapters"></div>
          <div class="detail-source-row"><div class="chapter-source-controls"><span id="d-source-slot"></span><span id="d-order-slot"></span></div></div>
          <div class="chapterlist" id="chlist"></div>
        </section>
      </div>
    </section>
    `;

  const detailImage = $('.detail img.cov');
  $('#d-title').textContent = d.title;
  $('#d-meta1').textContent = [d.status, d.year].filter(Boolean).join(' · ');
  $('#d-meta2').textContent = [d.authors && d.authors.join(', '), d.genres && d.genres.join(', ')].filter(Boolean).join(' · ');
  $('#d-desc').textContent = (d.description || '').slice(0, 1200);
  let primaryMetadata = null;
  const renderPrimaryInfo = () => {
    const info = primaryMetadata || d;
    $('#d-title').textContent = info.title || d.title;
    $('#d-meta1').textContent = [info.status, info.year].filter(Boolean).join(' · ');
    $('#d-meta2').textContent = [info.authors?.join(', '), info.genres?.join(', ')].filter(Boolean).join(' · ');
    $('#d-desc').textContent = (info.description || '').slice(0, 1200);
    if (primaryMetadata?.cover) loadImageInto(detailImage, primaryMetadata.cover);
    else loadImageInto(detailImage, [...(d.metadataProviders || []).map(provider => provider.cover), d.cover]);
  };
  renderPrimaryInfo();
  void metaLookup(d.title).catch(() => ({})).then(meta => {
    primaryMetadata = meta.anilist || meta.mangaupdates || null;
    if (primaryMetadata && detailImage.isConnected) renderPrimaryInfo();
  });

  let detailActionsScope = createScope();
  let chapterScope = createScope();
  let chapterDiscoveryActive = false;
  let chapterDiscoveryIncomplete = false;
  let chapterDiscoveryProgress = { loaded: d.chapters.length, total: Number(d.chapterCount) || d.chapters.length };
  let chapterDiscoveryRequest = 0;
  viewScope.onCleanup(() => { chapterDiscoveryRequest++; readerReturnCallback = null; detailActionsScope.destroy(); chapterScope.destroy(); });
  const renderDetailActions = () => {
    detailActionsScope.destroy(); detailActionsScope = createScope();
    detailActionsScope.button($('#back'), { label: 'Back', title: 'Back to search', variant: 'filled', className: 'detail-back-button', onclick: () => { location.hash = '#/search'; } });
    detailActionsScope.button($('#continue'), { label: continueReadingLabel(), variant: 'filled', size: 'm', className: 'continue-reading-button', disabled: !d.chapters.length || chapterDiscoveryActive, onclick: continueReading });
    detailActionsScope.button($('#d-order-slot'), { label: chapterOrderLabel(), variant: 'outlined', size: 'm', className: 'chapter-order-toggle', title: 'Toggle chapter order', onclick: toggleChapterOrder });
    const sourceOptions = allSourceProviders().filter(source => typeof source.adapter.search === 'function')
      .map(source => ({ value: source.id, text: source.name }));
    detailActionsScope.select($('#d-source-slot'), {
      label: 'Chapter source', value: d.source.id, options: sourceOptions,
      onchange: sourceId => switchChapterSource(sourceId),
    });
  };
  readerReturnCallback = () => {
    historyItem = S.history[historyKey(d.source.id, d.mangaId || d.id)];
    renderDetailActions();
  };

  let sourceRequest = 0;
  const switchChapterSource = async sourceId => {
    const source = allSourceProviders().find(item => item.id === sourceId);
    if (!source) return;
    if (source.id === d.source.id) { renderChapterList(); renderDetailActions(); return; }
    chapterDiscoveryRequest++;
    chapterDiscoveryActive = false;
    const request = ++sourceRequest;
    const list = $('#chlist');
    const loadingStartedAt = Date.now();
    const total = Math.max(1, Number(d.chapterCount) || d.chapters.length || 1);
    list.innerHTML = `<div class="chapter-empty source-loading"><span class="source-loading-label">Loading (0/${total})</span><span class="source-loading-animation"></span></div>`;
    const loadingScope = createScope();
    loadingScope.mount(M3.LoadingIndicator, $('.source-loading-animation', list), { size: 36, center: true });
    try {
      let mangaId = S.selectedSourceItems?.[source.id]?.id;
      if (!mangaId) {
        const key = title => String(title || '').normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        const queryResults = await searchSource(source, d.title, 1);
        const queryKey = key(d.title);
        const matches = (queryResults || []).filter(item =>
          key(item.title) === queryKey || (item.alternateTitles || []).some(title => key(title) === queryKey));
        if (matches.length !== 1) {
          throw new Error(matches.length ? 'Several titles matched; choose the MangaTaro title explicitly.' : 'No exact title or alternate-title match found.');
        }
        mangaId = matches[0].id;
      }
      const next = await aggregateSourceDetails(source, mangaId, allSourceProviders());
      const minimumVisibleMs = 250 - (Date.now() - loadingStartedAt);
      if (minimumVisibleMs > 0) await new Promise(resolve => setTimeout(resolve, minimumVisibleMs));
      loadingScope.destroy();
      if (request !== sourceRequest || S.detail !== d) return;
      next.chapters = sortChapters(next.chapters);
      next.source = source; next.mangaId = mangaId;
      d = next; src = source; S.detail = next; S.selectedTitle = next.title || S.selectedTitle;
      historyItem = S.history[historyKey(source.id, mangaId)];
      renderPrimaryInfo();
      chapterDiscoveryIncomplete = false;
      chapterDiscoveryProgress = { loaded: d.chapters.length, total: Number(d.chapterCount) || d.chapters.length };
      renderChapterList();
      renderDetailActions();
      startChapterDiscovery();
    } catch (error) {
      loadingScope.destroy();
      if (request !== sourceRequest) return;
      list.innerHTML = `<div class="chapter-empty">Could not load chapters from ${esc(source.name)}: ${esc(error.message)}</div>`;
      renderDetailActions();
    }
  };

  const readAt = async (idx) => {
    if (!Number.isInteger(idx) || idx < 0 || idx >= d.chapters.length || !d.chapters[idx]) {
      toast(d.chapters.length ? 'chapter is no longer available' : 'no chapters available', 'err');
      return;
    }
    openReader(d, idx);
  };
  const continueReadingLabel = () => {
    const savedLabel = historyItem?.chapterSourceId === d.source.id ? historyItem.chapterLabel : '';
    const match = String(savedLabel || '').match(/(?:chapter|ch\.?)[\s#-]*([\d.]+)/i);
    return match ? `Continue Chapter ${match[1]}` : (savedLabel ? `Continue ${savedLabel}` : 'Continue reading');
  };
  const continueReading = () => {
    if (!d.chapters.length || chapterDiscoveryActive) return;
    let savedIndex = historyItem && d.chapters.findIndex(ch =>
      (ch.id === historyItem.chapterId || ch.url === historyItem.chapterId) &&
      (!historyItem.chapterSourceId || (ch.sourceId || d.source.id) === historyItem.chapterSourceId));
    if (savedIndex < 0 && historyItem?.chapterSourceId === d.source.id) {
      const savedNumber = String(historyItem.chapterLabel || '').match(/(?:chapter|ch\.?)[\s#-]*([\d.]+)/i)?.[1];
      if (savedNumber) savedIndex = d.chapters.findIndex(ch => Number(ch.number) === Number(savedNumber));
    }
    readAt(savedIndex >= 0 ? savedIndex : firstChapterIndex(d.chapters));
  };

  const chapterOrderLabel = () => S.settings.chapterOrder === 'asc' ? 'Oldest first' : 'Newest first';
  const toggleChapterOrder = () => {
    S.settings.chapterOrder = S.settings.chapterOrder === 'asc' ? 'desc' : 'asc';
    saveSettings();
    d.chapters = sortChapters(d.chapters);
    renderChapterList();
    renderDetailActions();
  };

  const list = $('#chlist');
  const renderChapterList = () => {
    chapterScope.destroy(); chapterScope = createScope();
    list.classList.toggle('single-entry', d.chapters.length === 1);
    list.replaceChildren();
    const chapterTotal = d.chapterCount || d.chapters.length;
    $('#d-chapters').textContent = chapterDiscoveryActive
      ? `Loading ${chapterDiscoveryProgress.loaded}/${chapterDiscoveryProgress.total} chapters · ${src.name}`
      : chapterDiscoveryIncomplete
        ? `${d.chapters.length}/${chapterTotal} chapters loaded · ${src.name}`
        : `${chapterTotal} chapters · ${src.name}`;
    if (!d.chapters.length) {
      list.innerHTML = `<div class="chapter-empty">No chapters found on ${esc(src.name)}. Choose another source above to check it.</div>`;
      return;
    }
    d.chapters.forEach((ch, idx) => {
      const row = document.createElement('div');
      row.className = 'chapter';
      const host = document.createElement('span'); row.appendChild(host); list.appendChild(row);
      chapterScope.card(host, {
        variant: 'filled', className: 'chapter-m3-card', ariaLabel: `${ch.label} — ${src.name}`,
        onclick: () => readAt(idx),
        html: `<div class="chapter-content"><div class="cl">${esc(ch.label)}</div><div class="cd">${esc((ch.date || '').slice(0, 10))}</div><span class="cbz-slot"></span></div>`,
      });
      chapterScope.button(host.querySelector('.cbz-slot'), {
        label: 'PDF', title: 'Download chapter as PDF', variant: 'text', size: 's',
        onclick: event => { event?.stopPropagation?.(); downloadChapterPDF(d, ch); },
      });
    });
  };
  const startChapterDiscovery = async () => {
    const adapter = d.source.adapter;
    const expected = Number(d.chapterCount) || 0;
    if (d.source.id !== 'mangataro' || typeof adapter.discoverChapters !== 'function' || !expected || d.chapters.length >= expected) return;
    const snapshot = d;
    const request = ++chapterDiscoveryRequest;
    chapterDiscoveryActive = true;
    chapterDiscoveryIncomplete = false;
    chapterDiscoveryProgress = { loaded: d.chapters.length, total: expected };
    renderChapterList();
    renderDetailActions();
    try {
      const chapters = await adapter.discoverChapters(d.mangaId, progress => {
        if (request !== chapterDiscoveryRequest || d !== snapshot || S.detail !== snapshot) return;
        chapterDiscoveryProgress = { loaded: progress.loaded, total: progress.total || expected };
        $('#d-chapters').textContent = `Loading ${chapterDiscoveryProgress.loaded}/${chapterDiscoveryProgress.total} chapters · ${src.name}`;
      });
      if (request !== chapterDiscoveryRequest || d !== snapshot || S.detail !== snapshot) return;
      d.chapters = sortChapters(chapters);
      chapterDiscoveryIncomplete = d.chapters.length < expected;
    } catch (error) {
      if (request !== chapterDiscoveryRequest || d !== snapshot || S.detail !== snapshot) return;
      if (error.discoveredChapters?.length) d.chapters = sortChapters(error.discoveredChapters);
      chapterDiscoveryIncomplete = true;
      toast(`Loaded ${d.chapters.length}/${expected} MangaTaro chapters: ${error.message}`, 'err');
    } finally {
      if (request === chapterDiscoveryRequest && d === snapshot && S.detail === snapshot) {
        chapterDiscoveryActive = false;
        renderChapterList();
        renderDetailActions();
      }
    }
  };
  renderDetailActions();
  renderChapterList();
  startChapterDiscovery();
}

// ------------------------------------------------------- chapter downloads ---

async function downloadChapterPDF(d, ch) {
  toast('fetching pages…', '');
  let list;
  try { list = await pagesForChapter(ch, d); }
  catch (error) { toast('failed: ' + error.message, 'err'); return; }
  const pages = [];
  try {
    for (let i = 0; i < list.length; i++) {
      const blobUrl = await Net.loadImage(list[i].url, list[i].referer);
      const source = await fetch(blobUrl).then(response => response.blob());
      const bitmap = await createImageBitmap(source);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Could not prepare the page for PDF export.');
      context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0); bitmap.close();
      const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .92));
      if (!jpeg) throw new Error(`Could not encode page ${i + 1} for PDF export.`);
      pages.push({ data: new Uint8Array(await jpeg.arrayBuffer()), width: canvas.width, height: canvas.height });
      toast(`Preparing PDF (${i + 1}/${list.length})…`, '');
    }
    const pdf = makePdf(pages);
    const safe = value => String(value).replace(/[^\w .,#()'’-]+/g, '_').slice(0, 80);
    saveBlob(pdf, `${safe(d.title)} - ${safe(ch.label)}.pdf`, 'application/pdf');
    toast(`PDF saved (${(pdf.length / 1048576).toFixed(1)} MB)`, 'ok');
  } catch (error) { toast('PDF export failed: ' + error.message, 'err'); }
}


// ------------------------------------------------------------------ history --

function renderRecentlyViewed() {
  const items = Object.values(S.history).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const grid = $('#recent-grid'), empty = $('#recent-empty');
  grid.replaceChildren();
  if (!items.length) { empty.hidden = false; empty.textContent = 'Open a chapter and it will appear here.'; return; }
  empty.hidden = true;
  for (const item of items) {
    const card = document.createElement('article'); card.className = 'bm-search-card';
    const host = document.createElement('span'); card.appendChild(host); grid.appendChild(card);
    viewScope.card(host, {
      variant: 'elevated', className: 'bm-m3-result-card', ariaLabel: `${item.title} — open reading history`,
      onclick: () => { S.selectedTitle = item.title; S.selectedSourceItems = null; location.hash = `#/manga/${encodeURIComponent(item.sourceId)}/${encodeURIComponent(item.mangaId)}`; },
      html: `<div class="bm-result-poster"><img class="cov" alt="" loading="lazy"><div class="bm-result-title">${esc(item.title)}</div><div class="history-progress">${esc(item.chapterLabel || 'Started reading')}</div></div>`,
    });
    loadImageInto(host.querySelector('img.cov'), item.cover);
  }
}

// ----------------------------------------------------------------- settings --

function renderSettings() {
  settingsScope?.destroy(); settingsScope = createScope();
  const main = $('#settings-content');
  const st = S.settings;
  main.innerHTML = `

    <div class="set-block">
      <h2>Network</h2>
      <span id="s-backend-slot"></span>
      <span id="s-chapter-order-slot"></span>
      <span id="s-pip-slot"></span><span id="s-pport-slot"></span><span id="s-wisp-slot"></span>
      <div class="row"><span id="s-apply"></span><span id="s-test"></span></div>
      <div class="statusline" id="s-netstatus"></div>
      <div class="statusline">
        Pulsar carries raw TCP over WebRTC DataChannels; TLS+HTTP inside the tunnel is
        libcurl.js (bundled locally, LGPL-3.0). WISP relays are the same stack over
        websockets. COI headers are not required by this libcurl build; Pulsar needs HTTPS and working WebRTC/UDP reachability. Auto tries direct fetch first where allowed, then Pulsar and WISP in order.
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

  settingsScope.button($('#settings-close-slot'), { label: '×', title: 'Close settings', variant: 'text', square: true, onclick: () => setSettingsOpen(false) });
  settingsScope.select($('#s-backend-slot'), {
    label: 'Network backend', value: st.backend,
    options: [
      { value: 'auto', text: 'auto' },
      { value: 'pulsar', text: 'pulsar' },
      { value: 'wisp', text: 'wisp' },
    ],
  });
  settingsScope.select($('#s-chapter-order-slot'), {
    label: 'Chapter order', value: st.chapterOrder,
    options: [{ value: 'desc', text: 'Newest to oldest' }, { value: 'asc', text: 'Oldest to newest' }],
    onchange: value => { st.chapterOrder = value; saveSettings(); toast('Chapter order saved'); },
  });
  settingsScope.textField($('#s-pip-slot'), { label: 'Pulsar server IP', value: st.pulsarHost });
  settingsScope.textField($('#s-pport-slot'), { label: 'Pulsar port', value: String(st.pulsarPort) });
  settingsScope.textField($('#s-wisp-slot'), { label: 'WISP relay URL', value: st.wispUrl });
  settingsScope.textField($('#s-site-name-slot'), { label: 'Site name', placeholder: 'Name' });
  settingsScope.textField($('#s-site-url-slot'), { label: 'Madara site URL', placeholder: 'https://example.org' });
  const backendInput = $('#s-backend-slot select');
  const pipInput = $('#s-pip-slot input');
  const portInput = $('#s-pport-slot input');
  const wispInput = $('#s-wisp-slot input');
  const siteNameInput = $('#s-site-name-slot input');
  const siteUrlInput = $('#s-site-url-slot input');
  settingsScope.button($('#s-apply'), { label: 'Apply', variant: 'filled', size: 'm', onclick: () => {
    st.backend = backendInput.value;
    st.pulsarHost = pipInput.value.trim() || DEFAULTS.pulsarHost;
    st.pulsarPort = parseInt(portInput.value, 10) || 4393;
    st.wispUrl = wispInput.value.trim() || DEFAULTS.wispUrl;
    saveSettings();
    Net.configure({ backend: st.backend, pulsarHost: st.pulsarHost, pulsarPort: st.pulsarPort, wispUrl: st.wispUrl, resetTunnel: true });
    toast('Network settings applied');
  } });
  settingsScope.button($('#s-test'), { label: 'Test tunnels', variant: 'outlined', size: 'm', onclick: async () => {
    const out = $('#s-netstatus');
    out.textContent = 'Testing tunnels…';
    const results = [];
    results.push('Pulsar: ' + (await Net.warmup('pulsar') ? 'connected' : `failed — ${Net._testErrors?.pulsar || 'unknown error'}`));
    results.push('WISP: ' + (await Net.warmup('wisp') ? 'connected' : `failed — ${Net._testErrors?.wisp || 'unknown error'}`));
    out.textContent = results.join(' · ');
  } });
  settingsScope.button($('#s-site-add'), { label: 'Add', variant: 'filled', size: 'm', onclick: () => {
    const name = siteNameInput.value.trim() || 'site' + (st.customSites.length + 1);
    const base = siteUrlInput.value.trim();
    let parsed;
    try { parsed = new URL(base); } catch {}
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) { toast('Enter a valid HTTP(S) URL', 'err'); return; }
    st.customSites.push({ id: 'c' + Date.now().toString(36), name, base });
    saveSettings(); renderSites(); toast('Added site');
  } });

  let siteActionsScope = createScope();
  settingsScope.onCleanup(() => siteActionsScope.destroy());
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
    label: 'Image display', value: R.fit,
    options: [{ value: 'width', text: 'Fit width' }, { value: 'height', text: 'Fit height' }, { value: 'original', text: 'Original size' }],
    onchange: value => { R.fit = value; $('#reader').dataset.fit = value; S.settings.fit = value; saveSettings(); },
  });
  readerScope.button($('#r-prev'), { label: 'Previous', title: 'Previous chapter', variant: 'filled', className: 'reader-chapter-button', onclick: () => navigateReaderChapter('prev') });
  readerScope.button($('#r-next'), { label: 'Next', title: 'Next chapter', variant: 'filled', className: 'reader-chapter-button', onclick: () => navigateReaderChapter('next') });
}

function openReader(d, chapterIndex) {
  S.reader?.pageObserver?.disconnect();
  const chapter = d.chapters[chapterIndex];
  const saved = S.history[historyKey(d.source.id, d.mangaId || d.id)];
  const sameChapter = saved?.chapterId === chapter.id && saved.chapterSourceId === (chapter.sourceId || d.source.id);
  const R = {
    d, idx: chapterIndex,
    fit: S.settings.fit,
    pages: [], page: 0, loading: true, loadPromise: null,
    renderedPageCount: 0, pagePlaceholders: [], pageQueue: [], pageLoadsActive: 0,
    pageObserver: null, renderInitialized: false,
  };
  saveHistory(d, chapter, R.page, sameChapter ? saved.pageCount || 0 : 0);
  S.reader = R;
  const reader = $('#reader');
  reader.hidden = false;
  $('#main').hidden = true;
  $('#reader-nav').hidden = false;
  $('.bm-topbar').classList.add('reader-active');
  reader.dataset.fit = R.fit;

  const ch = d.chapters[R.idx];
  const chapterTitle = Number.isFinite(ch.number) ? String(ch.number) : String(ch.label || '').replace(/^chapter\s*/i, '');
  setPageTitle(d.title, chapterTitle);
  $('#r-title').textContent = d.title + ' — ' + ch.label;
  renderReaderControls(d, R);

  document.onkeydown = (e) => {
    if (reader.hidden) return;
    if (e.key === 'Escape') closeReader();
  };

  R.loadPromise = loadReaderPages();
}

function closeReader() {
  const mangaTitle = S.reader?.d.title;
  S.reader?.pageObserver?.disconnect();
  readerScope?.destroy(); readerScope = null;
  $('#reader').hidden = true;
  $('#main').hidden = false;
  $('#reader-nav').hidden = true;
  $('.bm-topbar').classList.remove('reader-active');
  $('#r-pages').replaceChildren();
  document.onkeydown = null;
  S.reader = null;
  if (mangaTitle) setPageTitle(mangaTitle);
  readerReturnCallback?.();
}

async function navigateReaderChapter(direction) {
  const R = S.reader;
  if (!R) return;
  const nextIndex = R.idx + (direction === 'next' ? 1 : -1);
  if (nextIndex >= 0 && nextIndex < R.d.chapters.length) {
    openReader(R.d, nextIndex);
    return;
  }
  if (direction === 'next' && R.d.source.id === 'mangataro') {
    let next = R.d.chapters[R.idx]?.nextChapter;
    if (!next && R.loading && R.loadPromise) {
      await R.loadPromise;
      if (S.reader !== R) return;
      next = R.d.chapters[R.idx]?.nextChapter;
    }
    if (next?.url) {
      const existing = R.d.chapters.findIndex(chapter => chapter.url === next.url || chapter.id === next.id);
      const index = existing >= 0 ? existing : R.idx + 1;
      if (existing < 0) R.d.chapters.splice(index, 0, next);
      openReader(R.d, index);
      return;
    }
  }
  toast(direction === 'next' ? 'No next chapter link was found.' : 'This is the first available chapter.');
}

async function loadReaderPages() {
  const R = S.reader;
  if (!R) return;
  R.loading = true;
  R.pages = [];
  R.error = '';
  R.loadingStartedAt = Date.now();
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
  const remainingLoadingMs = 250 - (Date.now() - R.loadingStartedAt);
  if (remainingLoadingMs > 0) await new Promise(resolve => setTimeout(resolve, remainingLoadingMs));
  if (S.reader !== R) return;
  R.loading = false;
  saveHistory(R.d, R.d.chapters[R.idx], R.page, R.pages.length);
  renderReaderPages();
}

function drainReaderPageQueue(R) {
  while (S.reader === R && R.pageLoadsActive < 4 && R.pageQueue.length) {
    const index = R.pageQueue.shift();
    const ph = R.pagePlaceholders[index];
    const page = R.pages[index];
    if (!ph?.isConnected || !page) continue;
    R.pageLoadsActive++;
    (async () => {
      try {
        let blobUrl;
        for (let attempt = 0; attempt < 2; attempt++) {
          try { blobUrl = await Net.loadImage(page.url, page.referer); break; }
          catch (error) {
            if (attempt) throw error;
            await new Promise(resolve => setTimeout(resolve, 600));
          }
        }
        if (!blobUrl) throw new Error(`Image request failed: ${page.url}`);
        if (S.reader !== R || !ph.isConnected) return;
        const img = document.createElement('img');
        img.src = blobUrl;
        img.alt = String(index + 1);
        img.loading = 'lazy';
        ph.replaceWith(img);
      } catch (error) {
        if (S.reader === R && ph.isConnected) {
          ph.classList.add('err');
          ph.innerHTML = `page ${index + 1} failed — ${esc(error.message || 'network error')}<br><a href="${esc(page.url)}" target="_blank" rel="noreferrer">Test exact image URL</a>`;
        }
      } finally {
        R.pageLoadsActive--;
        drainReaderPageQueue(R);
      }
    })();
  }
}

function renderReaderPages() {
  const R = S.reader;
  if (!R) return;
  const box = $('#r-pages');
  if (!R.renderInitialized) {
    box.innerHTML = '';
    R.renderInitialized = true;
    if (typeof IntersectionObserver !== 'undefined') {
      R.pageObserver = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const index = Number(entry.target.dataset.pageIndex);
          R.pageObserver.unobserve(entry.target);
          R.pageQueue.push(index);
        }
        drainReaderPageQueue(R);
      }, { root: $('#reader-body'), rootMargin: '900px 0px' });
    }
  }

  let emptyLoading = $('.reader-empty-loading', box);
  if (!R.pages.length && R.loading) {
    if (!emptyLoading) {
      emptyLoading = document.createElement('div');
      emptyLoading.className = 'r-placeholder reader-empty-loading';
      emptyLoading.innerHTML = '<span class="reader-loading-animation"></span>';
      box.append(emptyLoading);
      readerScope?.mount(M3.LoadingIndicator, $('.reader-loading-animation', emptyLoading), { size: 36, center: true });
    }
  } else {
    emptyLoading?.remove();
    if (!R.pages.length && !R.loading) {
      let error = $('.reader-empty-error', box);
      if (!error) { error = document.createElement('div'); error.className = `r-placeholder reader-empty-error ${R.error ? 'err' : ''}`; box.append(error); }
      error.textContent = R.error || 'no pages found';
    }
  }

  while (R.renderedPageCount < R.pages.length) {
    const index = R.renderedPageCount++;
    const ph = document.createElement('div');
    ph.className = 'r-placeholder';
    ph.dataset.pageIndex = String(index);
    ph.setAttribute('aria-label', 'Loading page');
    R.pagePlaceholders[index] = ph;
    box.append(ph);
    if (R.pageObserver) R.pageObserver.observe(ph);
    else { R.pageQueue.push(index); drainReaderPageQueue(R); }
  }

}

// --------------------------------------------------------------------- boot --

async function boot() {
  loadSettings();
  loadHistory();
  Net.configure({
    backend: S.settings.backend,
    pulsarHost: S.settings.pulsarHost,
    pulsarPort: S.settings.pulsarPort,
    wispUrl: S.settings.wispUrl,
  });
  renderHeader();
  route();
}

boot();
