import Net from '../net.js';
import { textOf, firstImgUrl } from './shared.js';

const WC = 'https://weebcentral.com';

export const weebcentral = {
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

