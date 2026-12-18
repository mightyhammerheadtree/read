import Net from '../net.js';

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

export const mangadex = {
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

