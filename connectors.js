// Source connectors. Every source normalizes to the same three operations:
//   search(sourceId, query, page)  -> [{id, title, cover, }]
//   details(sourceId, id)          -> {title, cover, description, status, authors,
//                                      genres, chapters: [{id, label, number, date, url}]}
//   pages(sourceId, chapterId)     -> [{url, referer}]
//
// Lineage: MangaDex (manga-tui / komf / Tachiyomi-Suwayomi), Comick
// (Tachiyomi/Suwayomi), WeebCentral + generic Madara (HakuNeko-style HTML
// connectors), AniList + MangaUpdates (komf metadata).

import Net from './net.js';

// ---------------------------------------------------------------- helpers ----

function textOf(el) { return el ? el.textContent.trim() : ''; }

function attrAll(doc, selector, attr) {
  return [...doc.querySelectorAll(selector)].map(el => (el.getAttribute(attr) || '').trim()).filter(Boolean);
}

function stripHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.textContent.trim();
}

function firstImgUrl(el) {
  const img = el && el.querySelector('img');
  if (!img) return null;
  return img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('src');
}

// ================================================================ MangaDex ===

const MD = 'https://api.mangadex.org';

function mdTitle(attrs) {
  const t = attrs.title;
  return (t && (t.en || Object.values(t)[0])) || 'untitled';
}

function mdCover(item) {
  const rel = (item.relationships || []).find(r => r.type === 'cover_art');
  if (!rel || !rel.attributes || !rel.attributes.fileName) return null;
  return `https://uploads.mangadex.org/covers/${item.id}/${rel.attributes.fileName}.256.jpg`;
}

const mangadex = {
  async search(q, page = 1) {
    const p = new URLSearchParams();
    p.set('title', q);
    p.set('limit', '24');
    p.set('offset', String((page - 1) * 24));
    p.append('includes[]', 'cover_art');
    p.append('contentRating[]', 'safe');
    p.append('contentRating[]', 'suggestive');
    p.append('contentRating[]', 'erotica');
    p.append('order[relevance]', 'desc');
    const d = await Net.getJSON(`${MD}/manga?${p}`);
    return d.data.map(m => ({
      id: m.id,
      title: mdTitle(m.attributes),
      cover: mdCover(m),
    }));
  },

  async details(id) {
    const p = new URLSearchParams();
    p.append('includes[]', 'cover_art');
    p.append('includes[]', 'author');
    p.append('includes[]', 'artist');
    const [info, chapters] = await Promise.all([
      Net.getJSON(`${MD}/manga/${id}?${p}`),
      mangadex.chapterList(id),
    ]);
    const a = info.data.attributes;
    return {
      title: mdTitle(a),
      cover: mdCover(info.data),
      description: a.description ? (a.description.en || Object.values(a.description)[0] || '') : '',
      status: a.status || '',
      authors: (info.data.relationships || []).filter(r => r.type === 'author' || r.type === 'artist')
        .map(r => r.attributes && r.attributes.name).filter(Boolean),
      genres: (a.tags || []).map(t => t.attributes && t.attributes.name && t.attributes.name.en).filter(Boolean),
      chapters,
    };
  },

  async chapterList(mangaId) {
    let offset = 0, all = [];
    for (let i = 0; i < 20; i++) { // 100 per page, up to 2000 chapters
      const p = new URLSearchParams();
      p.set('manga', mangaId);
      p.set('limit', '100');
      p.set('offset', String(offset));
      p.append('translatedLanguage[]', 'en');
      p.append('order[readableAt]', 'desc');
      const d = await Net.getJSON(`${MD}/chapter?${p}`);
      all = all.concat(d.data);
      const total = d.total || all.length;
      offset += 100;
      if (offset >= total) break;
    }
    return all
      .filter(c => !c.attributes.externalUrl)
      .map(c => {
        const a = c.attributes;
        const num = a.chapter != null ? parseFloat(a.chapter) : NaN;
        const vol = a.volume ? `Vol.${a.volume} ` : '';
        return {
          id: c.id,
          number: num,
          label: `${vol}Ch.${a.chapter || '?'}${a.title ? ' · ' + a.title : ''}`,
          date: a.publishAt || '',
          url: '',
        };
      }); // The app applies one shared configurable chapter sort after connector normalization.
  },

  async pages(chapterId) {
    const d = await Net.getJSON(`${MD}/at-home/server/${chapterId}`);
    const { baseUrl } = d;
    const { hash, data } = d.chapter;
    return data.map(f => ({ url: `${baseUrl}/data/${hash}/${f}`, referer: '' }));
  },
};

// ================================================================== Comick ===

const COMICK_API = 'https://api.comick.top';
const COMICK_IMG = 'https://meo.comick.pictures';

// Comick fronts the API with a JS challenge: responses can be an HTML page
// containing window.location.replace('...js-token-url'). We follow that once
// (the hop sets a cookie) and retry the original request.
async function comickGet(path, opts = {}) {
  const url = path.startsWith('http') ? path : COMICK_API + path;
  const get = async (u) => Net.getText(u, Object.assign({ backendHint: null, headers: opts.headers || {} }, opts));
  let body = await get(url);
  const m = body.match(/window\.location\.replace\('([^']+)'\)/);
  if (m) {
    try { await get(m[1]); } catch (_) { /* challenge hop failed; try original anyway */ }
    body = await get(url);
  }
  return body;
}

function comickGetJson(path) {
  return comickGet(path).then(t => {
    try { return JSON.parse(t); } catch (_) { throw new Error('Comick challenge not passed (try the Pulsar/WISP backend or a different network)'); }
  });
}

function ckCover(covers) {
  const c = (covers || []).find(x => x.b2key);
  return c ? `${COMICK_IMG}/${c.b2key}` : null;
}

const comick = {
  async search(q, page = 1) {
    const d = await comickGetJson(`/v1.0/search?q=${encodeURIComponent(q)}&page=${page}&limit=24`);
    return (d || []).map(r => ({
      id: r.slug,
      title: r.title || r.md_titles && r.md_titles[0] && r.md_titles[0].title || 'untitled',
      cover: ckCover(r.md_covers),
    }));
  },

  async details(slug) {
    const info = await comickGetJson(`/comic/${slug}?tachiyomi=true`);
    const c = info.comic || {};
    const hid = c.hid;
    let chapters = [];
    for (let p = 1; p <= 10; p++) {
      const d = await comickGetJson(`/comic/${hid}/chapters?lang=en&page=${p}&limit=100`);
      const list = d.chapters || [];
      chapters = chapters.concat(list);
      const total = d.total || chapters.length;
      if (chapters.length >= total || list.length === 0) break;
    }
    return {
      title: c.title || slug,
      cover: ckCover(c.md_covers),
      description: stripHtml(c.desc || ''),
      status: { 1: 'ongoing', 2: 'completed', 3: 'cancelled', 4: 'hiatus' }[c.status] || '',
      authors: [],
      genres: (c.md_comic_md_genres || []).map(g => g.md_genres && g.md_genres.name).filter(Boolean),
      chapters: chapters.map(ch => ({
        id: ch.hid,
        number: ch.chap != null ? parseFloat(ch.chap) : NaN,
        label: `${ch.vol ? 'Vol.' + ch.vol + ' ' : ''}Ch.${ch.chap || '?'}${ch.title ? ' · ' + ch.title : ''}`,
        date: ch.created_at || '',
        url: '',
      })),
    };
  },

  async pages(chapterHid) {
    const d = await comickGetJson(`/chapter/${chapterHid}?tachiyomi=true`);
    const imgs = (d.chapter && d.chapter.md_images) || [];
    return imgs.map(im => ({ url: `${COMICK_IMG}/${im.b2key}`, referer: '' }));
  },
};

// ============================================================== WeebCentral ===

const WC = 'https://weebcentral.com';

const weebcentral = {
  async search(q, page = 1) {
    const url = `${WC}/search?limit=32&offset=${(page - 1) * 32}&sort=Best+Match&text=${encodeURIComponent(q)}&other=None`;
    const doc = await Net.getDOM(url, { referer: `${WC}/search` });
    const out = [];
    const seen = new Set();
    for (const a of doc.querySelectorAll('a[href^="/series/"]')) {
      const href = a.getAttribute('href') || '';
      if (seen.has(href)) continue;
      const img = a.querySelector('img');
      if (!img) continue;
      seen.add(href);
      const title = (img.getAttribute('alt') || textOf(a.querySelector('span')) || textOf(a) || href).trim();
      const src = img.getAttribute('data-src') || img.getAttribute('src') || '';
      out.push({
        id: href.split('/series/')[1],
        title,
        cover: src.startsWith('http') ? src : (src ? WC + src : null),
      });
    }
    return out;
  },

  async details(id) {
    const [page, list] = await Promise.all([
      Net.getDOM(`${WC}/series/${id}`, { referer: WC + '/' }),
      Net.getDOM(`${WC}/series/${id}/full-chapter-list`, { referer: `${WC}/series/${id}` }),
    ]);
    const desc = page.querySelector('[itemprop="description"], .prose');
    const genres = [...page.querySelectorAll('a[href*="genre"]')].map(a => textOf(a)).filter(Boolean);
    const status = textOf(page.querySelector('.flex-col:nth-child(2) .text-slate-400')) ||
      [...page.querySelectorAll('span')].map(textOf).find(t => /ongoing|complete|hiatus|cancelled/i.test(t)) || '';
    const chapters = [];
    for (const a of list.querySelectorAll('a[href^="/chapters/"]')) {
      const href = a.getAttribute('href') || '';
      const span = a.querySelector('span');
      const label = textOf(span || a);
      const m = label.match(/chapter\s*([0-9.]+)/i);
      const date = textOf(a.querySelector('time, span:last-child'));
      chapters.push({
        id: href.split('/chapters/')[1],
        number: m ? parseFloat(m[1]) : NaN,
        label,
        date,
        url: '',
      });
    }
    return {
      title: textOf(page.querySelector('h1')) || id,
      cover: firstImgUrl(page.querySelector('article, section')),
      description: textOf(desc),
      status, authors: [], genres, chapters,
    };
  },

  async pages(chapterId) {
    const doc = await Net.getDOM(`${WC}/chapters/${chapterId}`, { referer: WC + '/' });
    const urls = [];
    for (const img of doc.querySelectorAll('img')) {
      const src = img.getAttribute('data-src') || img.getAttribute('src') || '';
      if (!src || !/^https?:/.test(src)) continue;
      if (!/\.(png|jpe?g|webp|gif)(\?|$)/i.test(src)) continue;
      urls.push(src);
    }
    return urls.map(u => ({ url: u, referer: WC + '/' }));
  },
};

// ============================================================ MangaTown ===
// MangaTown uses /manga/{slug}/ and /manga/{slug}/cNNN/{page}.html.
const MT = 'https://www.mangatown.com';
const mangatown = {
  async search(q) {
    const doc = await Net.getDOM(`${MT}/search?name=${encodeURIComponent(q)}`, { referer: MT + '/' });
    const out = [];
    const seen = new Set();
    for (const a of doc.querySelectorAll('.manga_text a, .manga_name a, a[href*="/manga/"]')) {
      const href = a.getAttribute('href') || '';
      if (!/\/manga\/[^/]+\//i.test(href)) continue;
      const url = new URL(href, MT);
      const path = url.pathname.match(/^(\/manga\/[^/]+\/)/i)?.[1];
      const title = textOf(a) || textOf(a.querySelector('img')) || a.querySelector('img')?.getAttribute('alt') || '';
      if (!path || !title || seen.has(path)) continue;
      seen.add(path);
      const card = a.closest('li, .manga_info, .manga-list, .manga_text, .manga') || a.parentElement;
      const image = firstImgUrl(card) || firstImgUrl(a);
      out.push({ id: MT + path, title, cover: image ? new URL(image, MT).href : null });
    }
    return out;
  },
  async details(id) {
    const url = id.startsWith('http') ? id : new URL(id, MT).href;
    const doc = await Net.getDOM(url, { referer: MT + '/' });
    const chapters = [];
    const seen = new Set();
    const links = doc.querySelectorAll('#chapter_list a, .chapter_list a, .chapter-list a, .chapter a, a[href*="/c"]');
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const pageUrl = new URL(href, url);
      const match = pageUrl.pathname.match(/^(.*\/manga\/[^/]+\/(c[^/]+)\/)(?:\d+\.html)?\/?$/i);
      if (!match) continue;
      const chapterPath = match[1];
      if (seen.has(chapterPath)) continue;
      seen.add(chapterPath);
      const raw = textOf(a) || a.getAttribute('title') || match[2];
      const label = /chapter|ch\.?\s*\d/i.test(raw) ? raw : `Chapter ${raw}`;
      const numText = match[2].match(/^c(\d+(?:\.\d+)?)/i)?.[1] || raw.match(/(?:chapter|ch\.?\s*)(\d+(?:\.\d+)?)/i)?.[1];
      const number = numText == null ? NaN : Number(numText);
      chapters.push({ id: `${pageUrl.origin}${chapterPath}1.html`, number, label, date: '', url: `${pageUrl.origin}${chapterPath}1.html` });
    }
    const cover = firstImgUrl(doc.querySelector('.detail_info, #manga_detail, .manga_info'));
    return {
      title: textOf(doc.querySelector('h1, .title-top, .detail_info h2')) || textOf(doc.querySelector('title')).replace(/\s*[-|].*$/, '') || 'MangaTown',
      cover: cover ? new URL(cover, url).href : null,
      description: textOf(doc.querySelector('.detail_info .summary, .detail_list, #content')),
      status: '', authors: [], genres: [], chapters,
    };
  },
  async pages(chapterUrl) {
    let url = chapterUrl.startsWith('http') ? chapterUrl : new URL(chapterUrl, MT).href;
    // MangaTown represents every page as a separate document, e.g. /c015/4.html.
    // Start from page 1 when the chapter listing only gives the chapter directory.
    if (/\/c[^/]+\/$/i.test(new URL(url).pathname)) url += '1.html';
    const pages = [];
    const seen = new Set();
    const chapterBase = new URL(url).pathname.match(/^(.*\/c[^/]+\/)/i)?.[1];
    for (let i = 0; url && i < 300 && !seen.has(url); i++) {
      seen.add(url);
      const doc = await Net.getDOM(url, { referer: MT + '/' });
      const image = doc.querySelector('#image, #pic img, .read_img img, #image-container img, .reader img, img[data-original]');
      let src = image && (image.getAttribute('data-src') || image.getAttribute('data-original') || image.getAttribute('src'));
      if (!src) {
        const html = doc.documentElement.innerHTML;
        const embedded = html.match(/(?:image|pic)(?:_url|_src|url)?\s*[:=]\s*["'](https?:[^"']+\.(?:jpe?g|png|webp)(?:\?[^"']*)?)["']/i);
        src = embedded && embedded[1];
      }
      if (src) pages.push({ url: new URL(src, url).href, referer: url });

      const nextNumber = Number(new URL(url).pathname.match(/\/(\d+)\.html$/)?.[1] || 0);
      const candidates = [...doc.querySelectorAll('a[href], select option')]
        .map(el => el.getAttribute('href') || el.value || '')
        .filter(Boolean)
        .map(href => new URL(href, url))
        .filter(link => chapterBase && link.pathname.startsWith(chapterBase) && /\/\d+\.html$/i.test(link.pathname))
        .filter(link => Number(link.pathname.match(/\/(\d+)\.html$/)[1]) > nextNumber)
        .sort((a, b) => Number(a.pathname.match(/\/(\d+)\.html$/)[1]) - Number(b.pathname.match(/\/(\d+)\.html$/)[1]));
      const next = doc.querySelector('a[rel="next"], a.next_page, a.next-page, #next_page');
      if (next) {
        const nextUrl = new URL(next.getAttribute('href'), url);
        if (chapterBase && nextUrl.pathname.startsWith(chapterBase) && /\/\d+\.html$/i.test(nextUrl.pathname)) candidates.unshift(nextUrl);
      }
      url = candidates[0]?.href || '';
    }
    if (!pages.length) throw new Error('MangaTown did not expose a reader image on the chapter page.');
    return pages;
  },
};

// ============================================================ Madara engine ===
// The Madara WordPress theme powers hundreds of manga sites. One engine covers
// them all; sites are either bundled or added by the user in Settings.

function makeMadara(siteId, name, base) {
  base = base.replace(/\/+$/, '');
  const referer = base + '/';
  return {
    id: siteId, name, base, engine: 'madara',
    async search(q) {
      const doc = await Net.getDOM(`${base}/?s=${encodeURIComponent(q)}&post_type=wp-manga`, { referer });
      const out = [];
      for (const item of doc.querySelectorAll('.c-tabs-item__content')) {
        const a = item.querySelector('.post-title h3 a, .post-title h5 a, .post-title a');
        if (!a) continue;
        out.push({
          id: a.getAttribute('href'),
          title: textOf(a),
          cover: firstImgUrl(item),
        });
      }
      // fallback: some Madara installs mark results differently
      if (!out.length) {
        for (const a of doc.querySelectorAll('.post-title a')) {
          const href = a.getAttribute('href') || '';
          if (href.includes(base)) out.push({ id: href, title: textOf(a), cover: null });
        }
      }
      return out;
    },

    async details(id) {
      const url = id.startsWith('http') ? id : base + id;
      const doc = await Net.getDOM(url, { referer });
      const genres = [...doc.querySelectorAll('.genres-content a')].map(a => textOf(a));
      const status = textOf(doc.querySelector('.post-status .summary-value:last-child, .post-status .summary-content'));
      const summary = doc.querySelector('.summary__content, .description-summary .summary__content');
      const holder = doc.querySelector('#manga-chapters-holder');
      const dataId = holder && holder.getAttribute('data-id');

      let chapterEls = [...doc.querySelectorAll('li.wp-manga-chapter')];
      if (!chapterEls.length) {
        // Modern Madara loads chapters via POST on the per-manga ajax endpoint;
        // older installs use admin-ajax.php with action=manga_get_chapters.
        const attempts = [];
        attempts.push(
          Net.getText(`${url.replace(/\/+$/, '')}/ajax/chapters/`, {
            method: 'POST', referer: url,
          }).catch(() => null)
        );
        attempts.push(
          Net.getText(`${base}/wp-admin/admin-ajax.php`, {
            method: 'POST', referer: url,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `action=manga_get_chapters&manga=${dataId || ''}`,
          }).catch(() => null)
        );
        const bodies = await Promise.all(attempts);
        for (const b of bodies) {
          if (!b) continue;
          const d = new DOMParser().parseFromString(b, 'text/html');
          if (d.querySelectorAll('li.wp-manga-chapter').length) {
            chapterEls = [...d.querySelectorAll('li.wp-manga-chapter')];
            break;
          }
        }
      }

      const chapters = chapterEls.map(li => {
        const a = li.querySelector('a');
        if (!a) return null;
        const label = textOf(a);
        const m = label.match(/chapter\s*([0-9.]+)/i);
        return {
          id: a.getAttribute('href'),
          number: m ? parseFloat(m[1]) : NaN,
          label,
          date: textOf(li.querySelector('.chapter-release-date i, .chapter-release-date a')),
          url: a.getAttribute('href'),
        };
      }).filter(Boolean);

      return {
        title: textOf(doc.querySelector('.post-title h1, .post-title h3, .c-banner .manga-title, h1')),
        cover: firstImgUrl(doc.querySelector('.summary_image')),
        description: summary ? summary.textContent.trim() : '',
        status, authors: [], genres, chapters,
      };
    },

    async pages(chapterUrl) {
      const doc = await Net.getDOM(chapterUrl, { referer });
      const urls = [];
      for (const img of doc.querySelectorAll('.reading-content img, .read-container img')) {
        // Madara image attributes often carry leading whitespace before the URL
        const src = (img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('src') || '').trim();
        if (src && /^https?:/.test(src) && !src.endsWith('.gif')) urls.push(src.split('?')[0].replace(/-\d+x\d+(?=\.[a-z]+$)/i, ''));
      }
      return urls.map(u => ({ url: u, referer }));
    },
  };
}

// ======================================================== metadata (komf) ====

async function anilist(title) {
  const query = `query ($s: String) { Page(perPage: 3) { media(search: $s, type: MANGA) { id title { romaji english } coverImage { extraLarge } description genres status averageScore format startDate { year } } } }`;
  const res = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ query, variables: { s: title } }),
  });
  const d = await res.json();
  const m = d.data && d.data.Page && d.data.Page.media && d.data.Page.media[0];
  if (!m) return null;
  return {
    provider: 'AniList',
    title: (m.title && (m.title.english || m.title.romaji)) || '',
    cover: m.coverImage && m.coverImage.extraLarge,
    description: m.description ? stripHtml(m.description) : '',
    genres: m.genres || [],
    score: m.averageScore != null ? m.averageScore + '/100' : '',
    status: m.status || '',
    year: m.startDate && m.startDate.year || '',
    url: `https://anilist.co/manga/${m.id}`,
  };
}

async function mangaupdates(title) {
  const d = await Net.getJSON('https://api.mangaupdates.com/v1/series/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ search: title, per_page: 3 }),
  });
  const r = d.results && d.results[0] && d.results[0].record;
  if (!r) return null;
  return {
    provider: 'MangaUpdates',
    title: r.title || '',
    cover: r.image && r.image.url ? r.image.url.replace(/^http:/, 'https:') : null,
    description: r.description || '',
    genres: (r.genres || []).map(g => g.genre),
    score: r.rating && r.rating.score ? r.rating.score.toFixed(1) + '/10' : '',
    status: r.status || '',
    year: r.year || '',
    url: `https://www.mangaupdates.com/series/${r.series_id}`,
  };
}

export async function metaLookup(title) {
  const [a, mu] = await Promise.all([anilist(title).catch(() => null), mangaupdates(title).catch(() => null)]);
  return { anilist: a, mangaupdates: mu };
}

// ============================================================== registry =====

export const BUILTIN_SOURCES = [
  { id: 'mangatown', name: 'MangaTown', engine: 'mangatown' },
  { id: 'mangadex', name: 'MangaDex', engine: 'mangadex' },
  { id: 'comick', name: 'Comick', engine: 'comick' },
  { id: 'weebcentral', name: 'WeebCentral', engine: 'weebcentral' },
  { id: 'madara-mangasushi', name: 'MangaSushi', engine: 'madara', base: 'https://mangasushi.org' },
];

const engines = { mangadex, comick, weebcentral, mangatown };

export function sources(customSites = []) {
  const list = BUILTIN_SOURCES.slice();
  for (const s of customSites) {
    list.push({ id: 'madara-' + s.id, name: s.name, engine: 'madara', base: s.base });
  }
  return list;
}

export function getEngine(source, customSites = []) {
  if (source.engine === 'madara') {
    return makeMadara(source.id, source.name, source.base);
  }
  const e = engines[source.engine];
  if (!e) throw new Error('unknown engine: ' + source.engine);
  return e;
}

export async function search(source, q, page = 1) {
  return getEngine(source).search(q, page);
}

export async function details(source, id) {
  return getEngine(source).details(id);
}

export async function pages(source, chapterId) {
  return getEngine(source).pages(chapterId);
}
