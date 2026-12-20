// Source registry and metadata aggregation. Each manga source is isolated in
// ./sources so its search, details, and page parsing can evolve independently.
import Net from './net.js';
import { mangatown } from './sources/mangatown.js';
import { mangataro } from './sources/mangataro.js';
import { mangafox } from './sources/mangafox.js';
import { aggregateDetails as mergeProviderDetails, loadChapterFromProviders, streamChapterFromProviders } from './sources/manager.js';
import { weebcentral } from './sources/weebcentral.js';
import { makeMadara } from './sources/madara.js';
import { anilist } from './sources/anilist.js';
import { mangaupdates } from './sources/mangaupdates.js';

export async function mangaDexMetadata(title) {
  if (!title) return null;
  const params = new URLSearchParams({ title, limit: '5', 'includes[]': 'cover_art' });
  for (const rating of ['safe', 'suggestive', 'erotica']) params.append('contentRating[]', rating);
  const { data = [] } = await Net.getJSON(`https://api.mangadex.org/manga?${params}`);
  const manga = data[0];
  if (!manga) return null;
  const attr = manga.attributes || {};
  const description = attr.description?.en || Object.values(attr.description || {})[0] || '';
  const coverName = manga.relationships?.find(rel => rel.type === 'cover_art')?.attributes?.fileName;
  return {
    title: Object.values(attr.title || {})[0] || title,
    description,
    cover: coverName ? `https://uploads.mangadex.org/covers/${manga.id}/${coverName}` : null,
    status: attr.status || '',
    year: attr.year || '',
  };
}

export async function metaLookup(title) {
  const [a, mu] = await Promise.all([
    anilist(title).catch(() => null),
    mangaupdates(title).catch(() => null),
  ]);
  return { anilist: a, mangaupdates: mu };
}

export const BUILTIN_SOURCES = [
  { id: 'mangatown', name: 'MangaTown', engine: 'mangatown', searchable: true },
  { id: 'mangataro', name: 'MangaTaro', engine: 'mangataro', searchable: true },
  { id: 'mangafox', name: 'MangaFox', engine: 'mangafox', searchable: true },
  { id: 'weebcentral', name: 'WeebCentral', engine: 'weebcentral' },
];

const engines = { mangatown, mangataro, mangafox, weebcentral };

export function sources(customSites = []) {
  return BUILTIN_SOURCES.concat(customSites.map(s => ({
    id: 'madara-' + s.id, name: s.name, engine: 'madara', base: s.base, searchable: true,
  })));
}

export function getEngine(source) {
  if (source.engine === 'madara') return makeMadara(source.id, source.name, source.base);
  const engine = engines[source.engine];
  if (!engine) throw new Error('unknown engine: ' + source.engine);
  return engine;
}

export function sourceCatalog(customSites = []) {
  return sources(customSites).map(source => ({ ...source, adapter: getEngine(source) }));
}

export async function aggregateSourceDetails(primarySource, mangaId, catalog, titleHint = '') {
  const source = catalog.find(item => item.id === primarySource.id) || { ...primarySource, adapter: getEngine(primarySource) };
  return mergeProviderDetails({ primarySource: source, mangaId, sourceCatalog: catalog, titleHint });
}

export async function loadSourcePages(chapter, catalog, preferredSource = 'mangatown') {
  return loadChapterFromProviders(chapter, catalog, preferredSource);
}

export function streamSourcePages(chapter, catalog, preferredSource = 'mangatown') {
  return streamChapterFromProviders(chapter, catalog, preferredSource);
}

export async function searchAll(query, page = 1, catalog = sourceCatalog()) {
  const providers = catalog.filter(source => source.searchable || source.adapter.searchable);
  const settled = await Promise.allSettled(providers.map(async source => ({
    source,
    results: await source.adapter.search(query, page),
  })));
  const groups = new Map();
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    const { source, results } = result.value;
    for (const item of results || []) {
      const key = String(item.title || '').normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      if (!key) continue;
      let groupKey = key;
      let group = groups.get(groupKey);
      if (group?.sourceIds.includes(source.id)) {
        groupKey = `${key}:${source.id}:${item.id}`;
        group = groups.get(groupKey);
      }
      if (!group) {
        group = { ...item, sourceId: source.id, sourceName: source.name, sourceIds: [], sourceNames: [] };
        groups.set(groupKey, group);
      }
      if (!group.sourceIds.includes(source.id)) {
        group.sourceIds.push(source.id);
        group.sourceNames.push(source.name);
      }
      if (!group.cover && item.cover) group.cover = item.cover;
    }
  }
  if (!groups.size && !settled.some(result => result.status === 'fulfilled')) {
    throw settled.find(result => result.status === 'rejected')?.reason || new Error('No searchable manga sources are configured.');
  }
  return [...groups.values()];
}

export async function search(source, query, page = 1) {
  return getEngine(source).search(query, page);
}

export async function details(source, id) {
  return getEngine(source).details(id);
}

export async function pages(source, chapterId) {
  return getEngine(source).pages(chapterId);
}
