import Net from '../net.js';
import { stripHtml } from './shared.js';

export async function anilist(title) {
  const query = `query ($s: String) { Page(perPage: 3) { media(search: $s, type: MANGA) { id title { romaji english } coverImage { extraLarge } description genres status averageScore format startDate { year } } } }`;
  const d = await Net.getJSON('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ query, variables: { s: title } }),
  });
  const m = d.data && d.data.Page && d.data.Page.media && d.data.Page.media[0];
  if (!m) return null;
  return {
    provider: 'AniList',
    title: (m.title && (m.title.english || m.title.romaji)) || '',
    cover: m.coverImage && m.coverImage.extraLarge,
    description: m.description ? stripHtml(m.description) : '',
    genres: m.genres || [],
    score: m.averageScore != null ? m.averageScore + '/100' : '',
    status: m.status || '',
    year: m.startDate && m.startDate.year || '',
    url: `https://anilist.co/manga/${m.id}`,
  };
}

