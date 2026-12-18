import Net from '../net.js';
import { stripHtml } from './shared.js';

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

export const comick = {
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

