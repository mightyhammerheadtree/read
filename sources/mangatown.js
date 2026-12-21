import Net from '../net.js';
import { textOf, firstImgUrl } from './shared.js';

const MT = 'https://www.mangatown.com';
const safeCover = (value, base) => {
  if (!value) return null;
  try {
    const url = new URL(value, base);
    if (/(?:^|\.)(?:mfcdn\.net|mangahere\.com)$/i.test(url.hostname)) return null;
    return url.href;
  } catch { return null; }
};
export const mangatown = {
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
      out.push({ id: MT + path, title, cover: image ? safeCover(image, MT) : null });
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
    const cover = safeCover(firstImgUrl(doc.querySelector('.detail_info, #manga_detail, .manga_info')), url);
    return {
      title: textOf(doc.querySelector('h1, .title-top, .detail_info h2')) || textOf(doc.querySelector('title')).replace(/\s*[-|].*$/, '') || 'MangaTown',
      cover: cover ? new URL(cover, url).href : null,
      description: textOf(doc.querySelector('.detail_info .summary, .detail_list, #content')),
      status: '', authors: [], genres: [], chapters,
    };
  },
  async *iteratePages(chapterUrl) {
    let url = chapterUrl.startsWith('http') ? chapterUrl : new URL(chapterUrl, MT).href;
    // MangaTown represents every page as a separate document, e.g. /c015/4.html.
    if (/\/c[^/]+\/$/i.test(new URL(url).pathname)) url += '1.html';
    const seen = new Set();
    const chapterBase = new URL(url).pathname.match(/^(.*\/c[^/]+\/)/i)?.[1];
    let count = 0;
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
      if (src) { count++; yield { url: new URL(src, url).href, referer: url }; }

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
    if (!count) throw new Error('MangaTown did not expose a reader image on the chapter page.');
  },
  async pages(chapterUrl) {
    const pages = [];
    for await (const page of this.iteratePages(chapterUrl)) pages.push(page);
    return pages;
  },
};

