export async function fetchAllCatalogRows(queryPage: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: any }>, size = 1000): Promise<any[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += size) {
    const result = await queryPage(from, from + size - 1);
    if (result.error) throw new Error(`Catalog context query failed: ${result.error.message || 'unknown error'}`);
    const page = result.data || [];
    rows.push(...page);
    if (page.length < size) return rows;
  }
}

// Limit the child process to the scheduling fields. Prices and identities
// still come from the individual article pages and the regular DB matcher.
export async function loadBrightCatalog(db: any, scraperId: string) {
  const { data, error } = await db.rpc('get_competitor_catalog_context', { p_scraper_id: scraperId });
  if (error || data?.version !== 1 || !Array.isArray(data.known) || !Array.isArray(data.seen) ||
      !Array.isArray(data.ownProducts) || !data.ownProducts.length ||
      [...data.known, ...data.seen].some(row => typeof row?.url !== 'string' || !row.url)) {
    throw new Error('Could not load complete Bright123 catalog');
  }
  return {
    known: data.known.map((row: any) => row.url),
    seen: data.seen.map((row: any) => row.url),
    skus: data.ownProducts.map((row: any) => row.sku).filter((sku: unknown) => typeof sku === 'string' && sku),
  };
}
