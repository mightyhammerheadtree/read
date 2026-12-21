// Provider orchestration. Adapters implement search(query,page), details(id),
// and pages(chapterId); this module normalizes provider results and merges them.
const cleanTitle = value => String(value || '').normalize('NFKD').toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function isTitleMatch(a, b) {
  const left = cleanTitle(a), right = cleanTitle(b);
  return !!left && !!right && (left === right || (Math.min(left.length, right.length) > 5 && (left.includes(right) || right.includes(left))));
}

async function mapConcurrent(items, limit, callback) {
  const output = Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try { output[index] = await callback(items[index], index); }
      catch (error) { output[index] = { error }; }
    }
  }));
  return output;
}

function mergeMetadata(entries, preferred) {
  const ordered = [...entries].sort((a, b) => Number(b.source.id === preferred) - Number(a.source.id === preferred));
  const first = ordered[0]?.detail || {};
  const take = key => ordered.map(entry => entry.detail?.[key]).find(value => value != null && value !== '' && (!Array.isArray(value) || value.length));
  const union = key => [...new Set(ordered.flatMap(entry => Array.isArray(entry.detail?.[key]) ? entry.detail[key] : []))];
  return {
    ...first,
    title: take('title') || '',
    cover: take('cover') || null,
    description: take('description') || '',
    status: take('status') || '',
    year: take('year') || '',
    authors: union('authors'),
    genres: union('genres'),
    metadataProviders: ordered.map(entry => ({
      sourceId: entry.source.id, sourceName: entry.source.name,
      title: entry.detail?.title || '', cover: entry.detail?.cover || null,
      description: entry.detail?.description || '', status: entry.detail?.status || '',
    })),
    coverCandidates: [...new Set(ordered.map(entry => entry.detail?.cover).filter(Boolean))],
  };
}

function mergeChapters(entries) {
  const groups = new Map();
  for (const { source, detail } of entries) {
    for (const chapter of detail.chapters || []) {
      const number = chapter.number != null && Number.isFinite(Number(chapter.number)) ? Number(chapter.number) : NaN;
      const key = Number.isFinite(number) ? `number:${number}` : `label:${cleanTitle(chapter.label)}:${source.id}`;
      const variant = { sourceId: source.id, sourceName: source.name, id: chapter.id, url: chapter.url || '' };
      const current = groups.get(key);
      if (!current) {
        groups.set(key, {
          ...chapter, number, sourceId: source.id, sourceName: source.name,
          variants: [variant], sourceNames: [source.name],
        });
      } else {
        current.variants.push(variant);
        if (!current.sourceNames.includes(source.name)) current.sourceNames.push(source.name);
        if (!current.date && chapter.date) current.date = chapter.date;
        if ((!current.label || current.label.length < String(chapter.label || '').length) && chapter.label) current.label = chapter.label;
      }
    }
  }
  return [...groups.values()].map(chapter => ({
    ...chapter,
    sourceName: chapter.sourceNames.join(' * '),
    providers: [...chapter.sourceNames],
  }));
}

/** Fetch the selected source and matching title/chapter providers in parallel.
 * If the selected source fails, titleHint lets other adapters recover.
 */
export async function aggregateDetails({ primarySource, mangaId, sourceCatalog, titleHint = '', primaryDetail = null, concurrency = 8 }) {
  const primaryEntry = { source: primarySource, detail: primaryDetail };
  if (!primaryEntry.detail) {
    try { primaryEntry.detail = await primarySource.adapter.details(mangaId); }
    catch (error) { primaryEntry.error = error; }
  }
  const title = primaryEntry.detail?.title || titleHint;
  if (!title) throw primaryEntry.error || new Error('Could not identify this manga title from any provider.');

  // If the selected provider already has chapters, trust that chapter list and
  // avoid slow, potentially false cross-source title matches. Other providers
  // remain a recovery path when the primary source has no usable chapters.
  const needsChapterRecovery = !primaryEntry.detail?.chapters?.length;
  const candidates = sourceCatalog.filter(source => source.id !== primarySource.id && needsChapterRecovery);
  const discovered = await mapConcurrent(candidates, concurrency, async source => {
    try {
      const results = await source.adapter.search(title, 1);
      const match = (results || []).find(item => isTitleMatch(item.title, title));
      if (!match) return null;
      const detail = await source.adapter.details(match.id);
      if (detail.title && !isTitleMatch(detail.title, title)) return null;
      return { source, mangaId: match.id, detail };
    } catch (error) {
      console.debug(`Provider ${source.name} skipped during detail aggregation`, error);
      return null;
    }
  });
  const entries = [];
  if (primaryEntry.detail) entries.push({ source: primarySource, mangaId, detail: primaryEntry.detail });
  for (const entry of discovered) if (entry && entry.detail) entries.push(entry);
  if (!entries.length) throw primaryEntry.error || new Error('No manga provider returned details.');

  const metadata = mergeMetadata(entries, primarySource.id);
  const chapters = mergeChapters(entries);
  return {
    ...metadata,
    source: primarySource,
    mangaId,
    chapters,
    providers: entries.map(({ source, mangaId: providerMangaId, detail }) => ({
      sourceId: source.id, sourceName: source.name, mangaId: providerMangaId, chapterCount: (detail.chapters || []).length,
    })),
  };
}

/** Stream page records from providers in preferred order. */
export async function* streamChapterFromProviders(chapter, sourceCatalog, preferredSource = 'mangatown') {
  const variants = (chapter.variants?.length ? chapter.variants : [{ sourceId: chapter.sourceId, id: chapter.id }])
    .sort((a, b) => Number(b.sourceId === preferredSource) - Number(a.sourceId === preferredSource));
  let lastError;
  for (const variant of variants) {
    const provider = sourceCatalog.find(source => source.id === variant.sourceId);
    if (!provider) continue;
    let yielded = 0;
    try {
      const pageRows = provider.adapter.iteratePages
        ? provider.adapter.iteratePages(variant.id)
        : await provider.adapter.pages(variant.id);
      for await (const page of pageRows) {
        if (!page?.url) continue;
        yielded++;
        yield page;
      }
      if (yielded) return;
      throw new Error(`${provider.name} returned no page images`);
    } catch (error) {
      lastError = error;
      if (yielded) throw error; // Once streaming starts, don't silently duplicate a partial chapter.
      console.warn(`${provider.name} page provider failed before its first page; trying the next provider`, error);
    }
  }
  throw lastError || new Error('No page providers are available for this chapter');
}

export async function loadChapterFromProviders(chapter, sourceCatalog, preferredSource = 'mangatown') {
  const pages = [];
  for await (const page of streamChapterFromProviders(chapter, sourceCatalog, preferredSource)) pages.push(page);
  return pages;
}
