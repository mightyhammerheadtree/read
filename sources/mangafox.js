import Net from '../net.js';
import { firstImgUrl, textOf } from './shared.js';

const FOX = 'https://fanfox.net';
const PAGE_LIMIT = 300;

function absolute(value, base) {
  if (!value) return '';
  try { return new URL(value, base).href; } catch { return ''; }
}

function safeImage(value, base) {
  const url = absolute(value, base);
  const host = url ? new URL(url).hostname : '';
  return url && !/(?:^|\.)(?:mangahere\.com|mfcdn\.net)$/i.test(host) ? url : '';
}

function mangaSlug(url) {
  try { return new URL(url, FOX).pathname.match(/^\/manga\/([^/]+)\/?/i)?.[1] || ''; }
  catch { return ''; }
}

function resultTitle(anchor) {
  const img = anchor.querySelector('img');
  return textOf(anchor.querySelector('.title, .manga-title, h3, h4')) ||
    textOf(anchor) || img?.getAttribute('alt') || img?.getAttribute('title') || '';
}

function isPlaceholderImage(url) {
  const path = new URL(url).pathname.toLowerCase();
  return /(?:loading|loader|spinner|placeholder|transparent|blank|wait)/i.test(path) || /\.gif$/i.test(path);
}

function imageFromPage(doc, pageUrl) {
  const selectors = [
    '#image', '#image img', '#reader img', '.reader-main img', '.reader-main-wr img',
    '.comic_wraCon img', '.read_img img', '.reader img', '.manga-reader img',
    'img[data-original]', 'img[data-src]', 'img[data-lazy-src]',
  ];
  const nodes = [...new Set(selectors.flatMap(selector => [...doc.querySelectorAll(selector)]))];
  for (const img of nodes) {
    const rawValues = ['data-original', 'data-src', 'data-lazy-src', 'data-url', 'src']
      .map(attribute => img.getAttribute(attribute)).filter(Boolean);
    for (const raw of rawValues) {
      const url = safeImage(raw, pageUrl);
      if (url && /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(url) && !isPlaceholderImage(url)) return url;
    }
  }
  // Reader templates sometimes expose the actual image only in inline config;
  // ignore loader GIFs instead of treating the endless spinner as page one.
  const html = doc.documentElement?.innerHTML || '';
  const matches = html.match(/https?:\\?\/\\?\/[^"'\s<>]+?\.(?:jpe?g|png|webp|gif)(?:\?[^"'\s<>]*)?/ig) || [];
  return matches.map(url => safeImage(url.replace(/\\\//g, '/'), pageUrl))
    .find(url => url && /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(url) && !isPlaceholderImage(url) && /(?:mangafox|fanfox|img|image|reader)/i.test(url)) || '';
}

function pageCount(doc, chapterBase) {
  const pages = [...doc.querySelectorAll('#pageMenu option, #pageSelect option, select[name*="page"] option, .page-select option')]
    .map(option => Number(option.value || option.textContent.match(/\d+/)?.[0]))
    .filter(Number.isFinite);
  if (pages.length) return Math.max(...pages);
  const links = [...doc.querySelectorAll('a[href]')]
    .map(a => new URL(a.href, FOX).pathname)
    .filter(path => !chapterBase || path.startsWith(chapterBase))
    .map(path => path.match(/\/c[^/]+\/(\d+)\.html$/i)?.[1])
    .filter(Boolean).map(Number);
  return links.length ? Math.max(...links) : 0;
}

export const mangafox = {
  async search(query, page = 1) {
    // FanFox uses a plain name search and exposes manga detail URLs under /manga/<slug>/.
    const url = `${FOX}/search?name=${encodeURIComponent(query)}${page > 1 ? `&page=${page}` : ''}`;
    const doc = await Net.getDOM(url, { referer: FOX + '/' });
    const results = [];
    const seen = new Set();
    for (const anchor of doc.querySelectorAll('a[href*="/manga/"]')) {
      const target = new URL(anchor.getAttribute('href') || '', url);
      const slug = mangaSlug(target.href);
      if (!slug || /\/c[^/]+\//i.test(target.pathname) || seen.has(slug)) continue;
      const title = resultTitle(anchor).replace(/\s+/g, ' ').trim();
      if (!title) continue;
      const card = anchor.closest('li, .manga-list, .manga, .list-story-item, .item') || anchor;
      const cover = safeImage(firstImgUrl(card) || firstImgUrl(anchor), url) || null;
      seen.add(slug);
      results.push({ id: `${FOX}/manga/${slug}/`, title, cover });
    }
    return results;
  },

  async details(id) {
    const url = absolute(id.startsWith('http') ? id : `/manga/${id}/`, FOX);
    if (!url) throw new Error('Invalid FanFox manga URL');
    const doc = await Net.getDOM(url, { referer: FOX + '/' });
    const slug = mangaSlug(url);
    const chapters = [];
    const seen = new Set();
    for (const anchor of doc.querySelectorAll('a[href*="/manga/"][href*="/c"]')) {
      const chapterUrl = absolute(anchor.getAttribute('href'), url);
      const parsed = new URL(chapterUrl);
      const match = parsed.pathname.match(/^\/manga\/([^/]+)\/(c[^/]+)\/(\d+)\.html$/i);
      if (!match || match[1] !== slug || !/^c\d+(?:\.\d+)?$/i.test(match[2])) continue;
      const chapterId = `${parsed.origin}/manga/${match[1]}/${match[2]}/1.html`;
      if (seen.has(chapterId)) continue;
      seen.add(chapterId);
      const text = (textOf(anchor) || '').replace(/\s+/g, ' ').trim();
      const title = (anchor.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
      const genericText = /^(?:read(?: now)?|read manga|start reading)$/i.test(text);
      if (genericText && !title) continue;
      const rawLabel = (genericText ? title : text) || title || match[2];
      const numberMatch = match[2].match(/^c(\d+(?:\.\d+)?)/i) || rawLabel.match(/(?:chapter|ch\.?\s*)(\d+(?:\.\d+)?)/i);
      if (/^(?:read(?: now)?|read manga|start reading)$/i.test(rawLabel)) continue;
      const number = numberMatch ? Number(numberMatch[1]) : NaN;
      const label = /chapter|ch\.?/i.test(rawLabel) ? rawLabel : `Ch.${rawLabel.replace(/^c/i, '')}`;
      chapters.push({ id: chapterId, number, label, date: '', url: chapterId });
    }
    const cover = safeImage(firstImgUrl(doc.querySelector('.detail_info, .detail, #detail, .manga-info, .detail-box')), url) || null;
    const title = textOf(doc.querySelector('h1, .detail-title, #title, .detail-info h2')) ||
      textOf(doc.querySelector('title')).replace(/\s*[-|].*$/, '') || slug;
    return {
      title, cover,
      description: textOf(doc.querySelector('.detail_info .summary, .detail-summary, .detail-info .content, #content')),
      status: textOf(doc.querySelector('.detail-info .status, .detail_info .status')),
      authors: [], genres: [], chapters,
    };
  },

  async *iteratePages(chapterUrl) {
    const first = absolute(chapterUrl, FOX);
    if (!first) throw new Error('Invalid FanFox chapter URL');
    const base = new URL(first);
    const chapterPath = base.pathname.match(/^(.*\/c[^/]+\/)(\d+)\.html$/i);
    if (!chapterPath) throw new Error('FanFox chapter URL should end in /cNNN/page.html');
    const basePath = chapterPath[1];
    const current = Number(chapterPath[2]);
    const doc = await Net.getDOM(first, { referer: FOX + '/' });
    let total = pageCount(doc, basePath);
    const seen = new Set();
    let count = 0;
    for (let i = current; i <= PAGE_LIMIT; i++) {
      const pageUrl = `${base.origin}${basePath}${i}.html`;
      let pageDoc = i === current ? doc : null;
      if (!pageDoc) {
        try { pageDoc = await Net.getDOM(pageUrl, { referer: first }); }
        catch (error) { if (i > current) break; throw error; }
      }
      const image = imageFromPage(pageDoc, pageUrl);
      if (!image || seen.has(image)) break;
      seen.add(image); count++;
      yield { url: image, referer: pageUrl };
      total = Math.max(total, pageCount(pageDoc, basePath));
      if (total && i >= total) break;
    }
    if (!count) throw new Error('FanFox reader image was not found on the chapter page');
  },
  async pages(chapterUrl) {
    const pages = [];
    for await (const page of this.iteratePages(chapterUrl)) pages.push(page);
    return pages;
  },
};
