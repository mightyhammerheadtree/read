import Net from '../net.js';
import { textOf, firstImgUrl } from './shared.js';

export function makeMadara(siteId, name, base) {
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

