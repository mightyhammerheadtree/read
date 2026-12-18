import Net from '../net.js';

export async function mangaupdates(title) {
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

