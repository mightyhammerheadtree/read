import Net from '../net.js';
import { textOf, firstImgUrl } from './shared.js';

const BASE = 'https://mangataro.org';
const absolute = (value, base) => { try { return new URL(value, base).href; } catch { return ''; } };
const slugFrom = path => path.match(/^\/(?:manga|series|title|comic|read)\/([^/]+)/i)?.[1] || path.match(/^\/([\w-]+)\/?$/i)?.[1] || '';
const chapterNumber = value => Number(value.match(/(?:ch(?:apter)?)[-\s.]*(\d+(?:\.\d+)?)/i)?.[1] || NaN);

function chapterLinks(doc, base, slug) {
  const out = [], seen = new Set();
  for (const a of doc.querySelectorAll('a[href*="/read/"]')) {
    const url = absolute(a.getAttribute('href'), base);
    if (!url || new URL(url).pathname.split('/')[2] !== slug || seen.has(url)) continue;
    seen.add(url);
    const number = chapterNumber(url);
    const raw = textOf(a).replace(/^(?:next|previous)\s+chapter\s*/i, '');
    const label = Number.isFinite(number) ? `Chapter ${number}` : raw || 'Chapter';
    out.push({ id: url, url, number, label, date: textOf(a.querySelector('time')) });
  }
  return out;
}

export const mangataro = {
  async search(query, page = 1) {
    const q = encodeURIComponent(query);
    for (const url of [`${BASE}/search?keyword=${q}&page=${page}`, `${BASE}/search?q=${q}&page=${page}`, `${BASE}/search?query=${q}&page=${page}`, `${BASE}/?s=${q}&page=${page}`]) {
      try {
        const doc = await Net.getDOM(url, { referer: BASE + '/' });
        const out = [], seen = new Set();
        for (const a of doc.querySelectorAll('a[href]')) {
          const href = absolute(a.getAttribute('href'), url), path = new URL(href).pathname;
          const read = path.match(/^\/read\/([^/]+)\/(ch[^/]+)\/?$/i);
          const detail = path.match(/^\/(?:manga|series|title|comic)\/([^/]+)\/?$/i);
          const card = a.closest('article, li, .manga-card, .book-item, .item') || a;
          const root = path.match(/^\/([\w-]+)\/?$/i);
          const reserved = /^(?:search|read|login|register|about|contact|category|categories|genre|genres)$/i;
          const slug = read?.[1] || detail?.[1] || (root && !reserved.test(root[1]) && card.querySelector('img') ? root[1] : '');
          if (!slug || seen.has(slug)) continue;
          const title = textOf(card.querySelector('h2,h3,h4,.title,[title]')) || textOf(a) || card.querySelector('img')?.alt || slug.replace(/-/g, ' ');
          const links = [...card.querySelectorAll('a[href]')].map(link => absolute(link.getAttribute('href'), url)).filter(Boolean);
          const readerLink = links.find(link => /\/read\/[^/]+\/ch[^/]+\/?$/i.test(new URL(link).pathname));
          const detailLink = links.find(link => /\/(?:manga|series|title|comic)\//.test(link));
          seen.add(slug);
          out.push({ id: readerLink || (read || root ? href : detailLink || `${BASE}/manga/${slug}`), title: title.trim(), cover: absolute(firstImgUrl(card) || '', url) || null });
        }
        if (out.length) return out;
      } catch (error) { if (!/HTTP 404/.test(error?.message || '')) throw error; }
    }
    return [];
  },

  async details(id) {
    const readerUrl = absolute(id, BASE);
    let url = readerUrl, doc;
    if (/^\/read\//i.test(new URL(readerUrl).pathname)) {
      try { url = `${BASE}/manga/${slugFrom(new URL(readerUrl).pathname)}`; doc = await Net.getDOM(url, { referer: BASE + '/' }); }
      catch { url = readerUrl; doc = await Net.getDOM(url, { referer: BASE + '/' }); }
    } else doc = await Net.getDOM(url, { referer: BASE + '/' });
    const slug = slugFrom(new URL(url).pathname);
    const title = textOf(doc.querySelector('h1')) || doc.querySelector('meta[property="og:title"]')?.content || slug.replace(/-/g, ' ');
    const image = doc.querySelector('meta[property="og:image"]')?.content || firstImgUrl(doc.querySelector('main, article, .manga-detail'));
    const description = doc.querySelector('meta[name="description"]')?.content || textOf(doc.querySelector('.description, .summary, [itemprop="description"]'));
    const chapters = chapterLinks(doc, url, slug);
    const match = new URL(readerUrl).pathname.match(/^\/read\/[^/]+\/(ch[^/]+)$/i);
    if (!chapters.length && match && url !== readerUrl) {
      try { chapters.push(...chapterLinks(await Net.getDOM(readerUrl, { referer: BASE + '/' }), readerUrl, slug)); } catch {}
    }
    if (match && !chapters.some(chapter => chapter.url === readerUrl)) {
      const number = chapterNumber(readerUrl);
      chapters.push({ id: readerUrl, url: readerUrl, number, label: Number.isFinite(number) ? `Chapter ${number}` : match[1], date: '' });
    }
    return { title, cover: absolute(image || '', url) || null, description, status: '', year: '', authors: [], genres: [], chapters };
  },

  async *iteratePages(chapterUrl) {
    const url = absolute(chapterUrl, BASE);
    const doc = await Net.getDOM(url, { referer: BASE + '/' });
    const html = doc.documentElement?.innerHTML || '';
    const candidates = [...doc.querySelectorAll('img')].map(img => img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original') || img.getAttribute('src') || '');
    const embedded = html.match(/(?:https?:\\?\/\\?\/[^"'\s<>]+|\/storage\/chapters\/[^"'\s<>]+)\.(?:webp|jpe?g|png)(?:\?[^"'\s<>]*)?/ig) || [];
    const urls = [...new Set([...candidates, ...embedded].map(value => absolute(value.replace(/\\\//g, '/'), url)).filter(value => /\/storage\/chapters\/[^/]+\/\d+\.(?:webp|jpe?g|png)(?:\?|$)/i.test(value)))].sort((a, b) => Number(a.match(/\/(\d+)\./)[1]) - Number(b.match(/\/(\d+)\./)[1]));
    if (!urls.length) throw new Error('MangaTaro did not expose chapter page images.');

    const first = new URL(urls[0]);
    const countEl = doc.querySelector('[data-page-count], [data-pages], [data-total-pages]');
    const countText = countEl?.getAttribute('data-page-count') || countEl?.getAttribute('data-pages') || countEl?.getAttribute('data-total-pages') || html.match(/(?:pageCount|totalPages|total_pages|totalPage)["'\s:=]+(\d+)/i)?.[1];
    const count = Number(countText) || 0;
    if (count > urls.length && urls.length === 1) {
      const match = first.pathname.match(/^(.*\/)(\d+)(\.[a-z\d]+)$/i);
      if (match) for (let page = 2; page <= Math.min(count, 300); page++) urls.push(`${first.origin}${match[1]}${String(page).padStart(match[2].length, '0')}${match[3]}`);
    }
    for (const page of urls) yield { url: page, referer: url };
  },

  async pages(chapterUrl) {
    const pages = [];
    for await (const page of this.iteratePages(chapterUrl)) pages.push(page);
    return pages;
  },
};
