interface CatalogJob {
  scraper_id: string;
  user_id: string;
  fetched_competitor_id: string | null;
  is_test_run: boolean | null;
  is_validation_run?: boolean | null;
}

interface CatalogScraper {
  user_id: string;
  competitor_id: string | null;
  supplier_id: string | null;
}

const article = /^https:\/\/www\.ljusbutik\.se\/sv\/articles\/\d+\.\d+\.\d+\/[A-Za-z0-9_-]+$/;

// During rollout an older stored scraper may still report a zero exit status
// after its crawler failed almost every request.
export function legacyLjusbutikFailure(line: string): string | null {
  if (!line.includes('Final request statistics') || line.startsWith('{')) return null;
  const plain = line.replace(/\x1b\[[0-9;]*m/g, '');
  const stats = plain.match(/CheerioCrawler:\s*Final request statistics:\s*(\{.*\})/);
  if (!stats) return null;
  try {
    const { requestsFinished: done, requestsFailed: failed } = JSON.parse(stats[1]);
    if (!Number.isSafeInteger(done) || !Number.isSafeInteger(failed) || done < 0 || failed < 0) return null;
    const total = done + failed;
    if (total && done < 0.9 * total) {
      return `Ljusbutik crawler finished ${done}/${total} requests, ${failed} failed (below 90% coverage)`;
    }
  } catch {
    // Unknown log formats are not proof of missing requests.
  }
  return null;
}

export async function loadLjusbutikPlan(job: CatalogJob, scraper: CatalogScraper, db: any) {
  const preview = job.is_test_run === true || job.is_validation_run === true;
  const userId = job.user_id;
  const competitorId = job.fetched_competitor_id;
  const scoped = userId && userId === scraper.user_id && competitorId &&
    competitorId === scraper.competitor_id && !scraper.supplier_id;
  if (!preview && (!scoped || job.is_test_run !== false)) {
    throw new Error('Ljusbutik run has no verified owner, competitor or run mode');
  }

  // Metadata previews can run before a competitor has been configured.
  // A real scrape must never silently fall back to a partial catalog.
  let catalog;
  if (scoped) {
    const { data, error } = await db.rpc('get_competitor_catalog_context', { p_scraper_id: job.scraper_id });
    if (!error && data?.version === 1 && Array.isArray(data.brands) &&
        Array.isArray(data.ownProducts) && Array.isArray(data.known) &&
        data.brands.length && data.ownProducts.length) {
      catalog = data;
    } else if (!preview) {
      throw new Error(`Could not load Ljusbutik catalog: ${error?.message || 'missing brands, own products or known URLs'}`);
    }
  }

  const checked = new Set<string>();
  return {
    catalog,
    preview,
    async recordChecks(event: { type: string; urls: unknown }) {
      const { urls } = event;
      if (event.type !== 'ljusbutik_url_checks' || !Array.isArray(urls) || urls.length < 1 || urls.length > 100 ||
          !urls.every(url => typeof url === 'string' && article.test(url))) {
        throw new Error('Invalid Ljusbutik URL check event (expected 1–100 canonical article URLs)');
      }
      if (preview) return;
      const fresh = [...new Set<string>(urls)].filter(url => !checked.has(url));
      if (!fresh.length) return;
      const checkedAt = new Date().toISOString();
      const { error } = await db.from('competitor_url_checks').upsert(fresh.map(url => ({
        user_id: userId, competitor_id: competitorId, url, last_checked_at: checkedAt,
      })), { onConflict: 'user_id,competitor_id,url' });
      if (error) throw new Error(`Could not save Ljusbutik URL checks: ${error.message}`);
      for (const url of fresh) checked.add(url);
    },
  };
}
