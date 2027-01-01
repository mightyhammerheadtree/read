import Net from '../net.js';
import { textOf, firstImgUrl } from './shared.js';

const BASE = 'https://mangapill.com';
const IMAGE_HOST = 'cdn.readdetectiveconan.com';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const abs = (value, base = BASE) => { try { return new URL(value, base).href; } catch { return ''; } };
const clean = value => String(value || '').replace(/\\\//g, '/').trim();
const safeImage = value => {
  const url = abs(clean(value));
  try { const parsed = new URL(url); return parsed.protocol === 'https:' && parsed.hostname === IMAGE_HOST && parsed.pathname.startsWith('/file/') ? url : ''; }
  catch { return ''; }
};
const seriesIdFrom = value => {
  const match = new URL(abs(value)).pathname.match(/^\/manga\/(\d+)\/([^/?#]+)$/);
  return match ? `${match[1]}/${match[2]}` : '';
};
const chapterIdFrom = value => {
  const match = new URL(abs(value)).pathname.match(/^\/chapters\/(\d+-\d+)\/([^/?#]+)$/);
  return match ? `${match[1]}/${match[2]}` : '';
};
const chapterNumber = label => String(label || '').match(/Chapter\s+([\d.]+)/i)?.[1] || '';

function parseSearch(doc) {
  const items = [], seen = new Set();
  for (const anchor of doc.querySelectorAll("a[href^='/manga/']")) {
    const id = seriesIdFrom(anchor.getAttribute('href'));
    const card = anchor.parentElement;
    const image = card?.querySelector('figure img') || anchor.querySelector('img') || card?.querySelector('img');
    if (!id || !image || seen.has(id)) continue;
    seen.add(id);
    const title = textOf(card?.querySelector('.font-black')) || image.getAttribute('alt')?.trim() || id.split('/')[1];
    items.push({ id, title, cover: safeImage(firstImgUrl(card) || image.getAttribute('src') || '') || null });
  }
  return items;
}

function parseDetail(doc, id) {
  const genres = [...doc.querySelectorAll("a[href*='genre=']")].map(textOf).filter(Boolean);
  const labels = new Map([...doc.querySelectorAll('label')].map(label => [textOf(label).toLowerCase(), textOf(label.nextElementSibling)]));
  const title = textOf(doc.querySelector('h1')) || id.split('/').slice(1).join('/');
  const image = doc.querySelector('img[data-src]');
  const description = textOf(doc.querySelector('p.text-sm')) || textOf(doc.querySelector('.description, .summary'));
  return {
    id, title, cover: safeImage(firstImgUrl(doc) || image?.getAttribute('src') || '') || null,
    description, status: labels.get('status') || '', year: Number(labels.get('year')) || '',
    authors: [], genres,
    chapters: [...doc.querySelectorAll("#chapters a[href^='/chapters/']")].map(anchor => {
      const chapterId = chapterIdFrom(anchor.getAttribute('href'));
      const label = textOf(anchor);
      return chapterId ? { id: chapterId, url: `${BASE}/chapters/${chapterId}`, number: Number(chapterNumber(label)) || NaN, label: label || 'Chapter', date: '' } : null;
    }).filter(Boolean),
  };
}

export const mangapill = {
  searchable: true,
  async search(query, page = 1) {
    const pageNo = Math.max(1, Math.min(200, Number(page) || 1));
    const url = query ? `${BASE}/search?q=${encodeURIComponent(query)}&page=${pageNo}` : `${BASE}/`;
    const doc = await Net.getDOM(url, { referer: `${BASE}/`, headers: { 'User-Agent': UA, Accept: 'text/html' } });
    return parseSearch(doc);
  },
  async details(id) {
    const [number, slug] = String(id).split('/');
    if (!/^\d{1,7}$/.test(number || '') || !/^[a-z0-9][a-z0-9-]{0,200}$/i.test(slug || '')) throw new Error('Invalid MangaPill series id.');
    const url = `${BASE}/manga/${number}/${slug}`;
    const doc = await Net.getDOM(url, { referer: `${BASE}/`, headers: { 'User-Agent': UA, Accept: 'text/html' } });
    return parseDetail(doc, id);
  },
  async pages(chapterId) {
    const id = chapterIdFrom(chapterId) || String(chapterId);
    const [key, slug] = id.split('/');
    if (!/^\d{1,7}-\d{1,12}$/.test(key || '') || !/^[a-z0-9][a-z0-9-]{0,200}$/i.test(slug || '')) throw new Error('Invalid MangaPill chapter id.');
    const url = `${BASE}/chapters/${key}/${slug}`;
    const doc = await Net.getDOM(url, { referer: `${BASE}/`, headers: { 'User-Agent': UA, Accept: 'text/html' } });
    const images = [...doc.querySelectorAll('img[data-src]')].map(image => safeImage(image.getAttribute('data-src') || image.getAttribute('src') || '')).filter(Boolean);
    return [...new Set(images)].map(image => ({ url: image, referer: `${BASE}/` }));
  },
};
