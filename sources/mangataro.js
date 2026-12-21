import Net from '../net.js';
import { textOf, firstImgUrl } from './shared.js';

const BASE = 'https://mangataro.org';
const absolute = (value, base) => { try { return new URL(value, base).href; } catch { return ''; } };
const slugFrom = path => path.match(/^\/(?:manga|series|title|comic|read)\/([^/]+)/i)?.[1] || path.match(/^\/([\w-]+)\/?$/i)?.[1] || '';
const chapterNumber = value => Number(value.match(/(?:ch(?:apter)?)[-\s.]*(\d+(?:\.\d+)?)/i)?.[1] || NaN);

function resultCard(anchor) {
  let node = anchor;
  for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
    if (!node.querySelector?.('img')) continue;
    const text = textOf(node);
    if (text.length > 1600) continue;
    if (node.querySelector('h1,h2,h3,h4,.title,[class*="subtitle"],[class*="alternative"]') || text.length > textOf(anchor).length) return node;
  }
  return anchor;
}

function mangaChapterLink(anchor, base, slug, allowDifferentSlug = false) {
  const url = absolute(anchor.getAttribute('href'), base);
  const match = url && new URL(url).pathname.match(/^\/read\/([^/]+)\/(ch[^/]+)\/?$/i);
  if (!match || (!allowDifferentSlug && match[1] !== slug)) return null;
  const text = textOf(anchor) || anchor.getAttribute('title') || '';
  const number = chapterNumber(url) || chapterNumber(text);
  return { id: url, url, number, label: Number.isFinite(number) ? `Chapter ${number}` : text || 'Chapter', date: textOf(anchor.querySelector('time')) };
}

function firstChapterLink(doc, mangaUrl, slug) {
  const links = [...doc.querySelectorAll('a[href*="/read/"]')]
    .map(anchor => ({ anchor, chapter: mangaChapterLink(anchor, mangaUrl, slug, true) }))
    .filter(({ chapter }) => chapter)
    .filter(({ anchor }) => !/\b(?:next|previous)\s+chapter\b/i.test(textOf(anchor)));
  const reading = links.find(({ anchor }) => /(?:read|start)\s+(?:first\s+)?chapter/i.test(textOf(anchor)));
  if (reading) return reading.chapter;
  links.sort((a, b) => (Number.isFinite(a.chapter.number) ? a.chapter.number : Infinity) - (Number.isFinite(b.chapter.number) ? b.chapter.number : Infinity));
  return links[0]?.chapter || null;
}

function nextChapterLink(doc, chapterUrl, slug) {
  const relNext = doc.querySelector('link[rel="next"][href]');
  if (relNext) {
    const chapter = mangaChapterLink({
      textContent: '',
      getAttribute: name => name === 'href' ? relNext.getAttribute('href') : '',
      querySelector: () => null,
    }, chapterUrl, slug);
    if (chapter && chapter.url !== chapterUrl) return chapter;
  }
  for (const anchor of doc.querySelectorAll('a[href*="/read/"]')) {
    const text = [textOf(anchor), anchor.getAttribute('title'), anchor.getAttribute('aria-label')].filter(Boolean).join(' ');
    if (!/\bnext\s+chapter\b/i.test(text)) continue;
    const chapter = mangaChapterLink(anchor, chapterUrl, slug);
    if (chapter && chapter.url !== chapterUrl) return chapter;
  }
  return null;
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
          const card = a.closest('article, li, .manga-card, .book-item, .item') || resultCard(a);
          const root = path.match(/^\/([\w-]+)\/?$/i);
          const reserved = /^(?:search|read|login|register|about|contact|category|categories|genre|genres)$/i;
          const slug = read?.[1] || detail?.[1] || (root && !reserved.test(root[1]) && card.querySelector('img') ? root[1] : '');
          if (!slug || seen.has(slug)) continue;
          const title = textOf(card.querySelector('h2,h3,h4,.title,[title]')) || textOf(a) || card.querySelector('img')?.alt || slug.replace(/-/g, ' ');
          const alternateTitleNodes = [...card.querySelectorAll('.subtitle, .sub-title, .alt-title, .alternative-title, [class*="alternative"], [class*="subtitle"], span, p, small, div, [title], [data-title], [aria-label]')];
          const alternateTitleValues = alternateTitleNodes.flatMap(node => [
            textOf(node), node.getAttribute('title'), node.getAttribute('data-title'), node.getAttribute('aria-label'),
          ]).concat(card.querySelector('img')?.alt || '');
          const alternateTitles = [...new Set(alternateTitleValues.flatMap(value => String(value || '').split(/\s*[,，|/]\s*/)
            .map(name => name.trim()).filter(name => name && name.length <= 100 && name !== title.trim())))];
          const links = [...card.querySelectorAll('a[href]')].map(link => absolute(link.getAttribute('href'), url)).filter(Boolean);
          const detailLink = links.find(link => /\/(?:manga|series|title|comic)\//.test(link));
          seen.add(slug);
          out.push({ id: detailLink || `${BASE}/manga/${slug}`, title: title.trim(), alternateTitles: [...new Set(alternateTitles)], cover: absolute(firstImgUrl(card) || '', url) || null });
        }
        if (out.length) return out;
      } catch (error) { if (!/HTTP 404/.test(error?.message || '')) throw error; }
    }
    return [];
  },

  async details(id) {
    const requestedUrl = absolute(id, BASE);
    const requestedPath = new URL(requestedUrl).pathname;
    const readerMatch = requestedPath.match(/^\/read\/([^/]+)\/(ch[^/]+)\/?$/i);
    const slug = slugFrom(requestedPath);
    const mangaUrl = `${BASE}/manga/${slug}`;
    const doc = await Net.getDOM(mangaUrl, { referer: BASE + '/' });
    const title = textOf(doc.querySelector('h1')) || doc.querySelector('meta[property="og:title"]')?.content || slug.replace(/-/g, ' ');
    const image = doc.querySelector('meta[property="og:image"]')?.content || firstImgUrl(doc.querySelector('main, article, .manga-detail'));
    const description = doc.querySelector('meta[name="description"]')?.content || textOf(doc.querySelector('.description, .summary, [itemprop="description"]'));
    const pageText = textOf(doc.body || doc.documentElement);
    const chapterCount = Number(pageText.match(/\bread\s*\(\s*(\d+)\s*\)/i)?.[1]) ||
      Number(pageText.match(/\b(\d+)\s+chapters?\b/i)?.[1]) || 0;
    let first = firstChapterLink(doc, mangaUrl, slug);
    if (readerMatch) {
      const currentUrl = requestedUrl;
      first = { id: currentUrl, url: currentUrl, number: chapterNumber(currentUrl), label: Number.isFinite(chapterNumber(currentUrl)) ? `Chapter ${chapterNumber(currentUrl)}` : 'Chapter', date: '' };
    }
    return {
      title, cover: absolute(image || '', mangaUrl) || null, description, chapterCount,
      status: '', year: '', authors: [], genres: [], chapters: first ? [first] : [],
    };
  },

  async *iteratePages(chapterUrl, currentChapter = null, onProgress = null) {
    const url = absolute(chapterUrl, BASE);
    onProgress?.({ status: `Getting images from URL: ${url}` });
    const doc = await Net.getDOM(url, { referer: BASE + '/' });
    const slug = slugFrom(new URL(url).pathname);
    const next = nextChapterLink(doc, url, slug);
    if (currentChapter) {
      currentChapter.nextChapter = next ? {
        ...next,
        sourceId: 'mangataro', sourceName: 'MangaTaro',
        variants: [{ sourceId: 'mangataro', sourceName: 'MangaTaro', id: next.id, url: next.url }],
      } : null;
    }
    const html = doc.documentElement?.outerHTML || '';
    const readerRoot = doc.querySelector('#chapter-images-container, #readerarea, #reader-area, .reader-area, .reader-content, .reading-content, .chapter-reader, .chapter-pages, .page-container') || doc;
    const candidates = [...readerRoot.querySelectorAll('img, source')].flatMap(img => [
      img.getAttribute('data-original'), img.getAttribute('data-src'), img.getAttribute('data-lazy-src'), img.getAttribute('src'),
      ...(img.getAttribute('srcset') || '').split(',').map(value => value.trim().split(/\s+/)[0]),
    ].filter(Boolean));
    // Do not scan the entire document for storage URLs: social metadata such
    // as og:image contains a single preview image, not the chapter page list.
    // Only reader elements (or actual serialized page filenames below) count.
    let urls = [...new Set(candidates.map(value => absolute(value.replace(/\\\//g, '/'), url)).filter(value => /\/storage\/chapters\/[^/]+\/[^/]+\.(?:webp|jpe?g|png)(?:\?|$)/i.test(value)))];
    const ogImage = doc.querySelector('meta[property="og:image"]')?.getAttribute('content') || '';
    const pageSeed = urls[0] || absolute(ogImage, url);
    // If the reader exposes images directly, prefer one storage directory
    // rather than mixing thumbnails from unrelated chapters.
    const selectPageDirectory = values => {
      const groups = new Map();
      for (const value of values) {
        const parsed = new URL(value);
        const key = `${parsed.origin}${parsed.pathname.slice(0, parsed.pathname.lastIndexOf('/') + 1)}`;
        if (!groups.has(key)) groups.set(key, new Set());
        groups.get(key).add(value);
      }
      return [...groups.values()].sort((a, b) => {
        const external = group => [...group].some(value => new URL(value).origin !== BASE);
        const hostPreference = Number(external(b)) - Number(external(a));
        return hostPreference || b.size - a.size;
      })[0] || new Set();
    };
    let pageGroup = selectPageDirectory(urls);
    // Some reader scripts serialize page filenames separately from the storage
    // directory; resolve only filenames actually present in the source HTML.
    const pageNames = [...html.matchAll(/["'`]((?:\.\/)?[^"'`/\\]{1,100}\.(?:webp|jpe?g|png))(?:\?[^"'`]*)?["'`]/ig)]
      .map(match => match[1].replace(/^\.\//, '')).filter(name => /^\d+\.(?:webp|jpe?g|png)$/i.test(name));
    const storageBase = pageGroup.values().next().value && new URL('.', pageGroup.values().next().value).href;
    if (storageBase) pageGroup = new Set([...pageGroup, ...pageNames.map(name => absolute(name, storageBase))]);
    urls = [...pageGroup].sort((a, b) => {
      const pageNumber = value => Number(value.match(/\/(\d+)\.(?:webp|jpe?g|png)/i)?.[1]);
      const an = pageNumber(a), bn = pageNumber(b);
      return Number.isFinite(an) && Number.isFinite(bn) ? an - bn : 0;
    });
    // The static HTML can contain only a loading shell while MangaTaro's
    // browser script later creates the page elements. When no full list is
    // available, use the actual first-page URL (or chapter preview URL) as the
    // seed and probe consecutive page URLs through the configured tunnel. Stop
    // only on an upstream 404; surface other failures instead of truncating.
    const seedMatch = pageSeed.match(/^(https?:\/\/[^/]+\/storage\/chapters\/[^/]+\/)(\d+)\.(webp|jpe?g|png)(\?.*)?$/i);
    let probedCount = 0;
    let usedProbeFallback = false;
    if (urls.length <= 1 && seedMatch) {
      usedProbeFallback = true;
      const [, directory, digits, extension, query = ''] = seedMatch;
      const start = Number(digits);
      for (let pageNumber = start; pageNumber < start + 500; pageNumber++) {
        const candidate = `${directory}${String(pageNumber).padStart(digits.length, '0')}.${extension}${query}`;
        onProgress?.({ status: `Checking next image URL… ${probedCount} found` });
        let probeError;
        let exists = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await Net.checkImage(candidate, url);
            exists = true;
            break;
          } catch (error) {
            probeError = error;
            if (/HTTP 404 probing image/i.test(error.message || '')) break;
            if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
          }
        }
        if (!exists) {
          if (/HTTP 404 probing image/i.test(probeError?.message || '')) break;
          throw probeError || new Error(`Could not verify MangaTaro page ${candidate}`);
        }
        probedCount++;
        urls.push(candidate);
        yield { url: candidate, referer: url, sourceId: 'mangataro' };
      }
    }
    // Preserve page URLs found directly in reader markup, avoiding duplicates
    // when the fallback probe already streamed its discovered pages.
    if (!usedProbeFallback) {
      for (const page of urls) yield { url: page, referer: url, sourceId: 'mangataro' };
    }
    const imageCount = usedProbeFallback ? probedCount : urls.length;
    onProgress?.({
      status: `${imageCount} image URL${imageCount === 1 ? '' : 's'} found`,
      html,
      imageCount,
    });
    if (!imageCount) throw new Error('MangaTaro did not expose chapter page images.');
  },

  async pages(chapterUrl) {
    const pages = [];
    for await (const page of this.iteratePages(chapterUrl)) pages.push(page);
    return pages;
  },
};
