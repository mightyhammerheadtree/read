// Provider orchestration for chapter-page streams; detail lookup is source-local.
/** Stream page records from the selected provider. */
export async function* streamChapterFromProviders(chapter, sourceCatalog, onProgress) {
  const variants = chapter.variants?.length ? chapter.variants : [{ sourceId: chapter.sourceId, id: chapter.id }];
  let lastError;
  for (const variant of variants) {
    const provider = sourceCatalog.find(source => source.id === variant.sourceId);
    if (!provider) continue;
    let yielded = 0;
    try {
      const pageRows = provider.adapter.iteratePages
        ? provider.adapter.iteratePages(variant.url || variant.id, { ...chapter, onProgress })
        : await provider.adapter.pages(variant.url || variant.id);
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

export async function loadChapterFromProviders(chapter, sourceCatalog) {
  const pages = [];
  for await (const page of streamChapterFromProviders(chapter, sourceCatalog)) pages.push(page);
  return pages;
}
