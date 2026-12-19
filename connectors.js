// Source registry and metadata aggregation. Each manga source is isolated in
// ./sources so its search, details, and page parsing can evolve independently.
import { mangatown } from './sources/mangatown.js';
import { mangadex } from './sources/mangadex.js';
import { mangafox } from './sources/mangafox.js';
import { aggregateDetails as mergeProviderDetails, loadChapterFromProviders, streamChapterFromProviders } from './sources/manager.js';
import { weebcentral } from './sources/weebcentral.js';
import { makeMadara } from './sources/madara.js';
import { anilist } from './sources/anilist.js';
import { mangaupdates } from './sources/mangaupdates.js';

export async function metaLookup(title) {
  const [a, mu] = await Promise.all([
    anilist(title).catch(() => null),
    mangaupdates(title).catch(() => null),
  ]);
  return { anilist: a, mangaupdates: mu };
}

export const BUILTIN_SOURCES = [
  { id: 'mangatown', name: 'MangaTown', engine: 'mangatown' },
  { id: 'mangadex', name: 'MangaDex', engine: 'mangadex' },
  { id: 'mangafox', name: 'MangaFox', engine: 'mangafox' },
  { id: 'weebcentral', name: 'WeebCentral', engine: 'weebcentral' },
];

const engines = { mangatown, mangadex, mangafox, weebcentral };

export function sources(customSites = []) {
  return BUILTIN_SOURCES.concat(customSites.map(s => ({
    id: 'madara-' + s.id, name: s.name, engine: 'madara', base: s.base,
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

export async function search(source, query, page = 1) {
  return getEngine(source).search(query, page);
}

export async function details(source, id) {
  return getEngine(source).details(id);
}

export async function pages(source, chapterId) {
  return getEngine(source).pages(chapterId);
}
