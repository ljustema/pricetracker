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
  script_metadata?: { catalog_plan?: string; adaptive_pacing?: boolean };
}

interface Checkpoint {
  type: 'ljusbutik_checkpoint';
  progress: Record<string, unknown>;
  blockedUntil: string | null;
}

function validInstant(value: unknown): value is string {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value))) return false;
  // Date.parse alone silently turns February 30 into a date in March.
  const day = value.slice(0, 10);
  return new Date(day).toISOString().slice(0, 10) === day;
}

function validProgress(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Buffer.byteLength(JSON.stringify(value), 'utf8') <= 1024 * 1024;
}

async function loadPacing(db: any, scraperId: string) {
  const table = 'ljusbutik_collection_state';
  const { data, error } = await db.from(table).select('progress,blocked_until,updated_at')
    .eq('scraper_id', scraperId).single();
  if (error || !data || !validProgress(data.progress) || !validInstant(data.updated_at) ||
      (data.blocked_until !== null && !validInstant(data.blocked_until))) {
    throw new Error(`Could not load Ljusbutik pacing: ${error?.message || 'missing or invalid state'}`);
  }
  if (data.blocked_until && Date.parse(data.blocked_until) > Date.now()) {
    throw new Error(`Ljusbutik requests paused until ${data.blocked_until}`);
  }
  // Compare the exact database value (including microseconds) on each write.
  // A second pass must never clear a cooldown or replace newer discovery work.
  let version = data.updated_at;
  return {
    pacing: data.progress,
    blockedUntil: data.blocked_until,
    async save(event: Checkpoint) {
      const stamp = new Date(Math.max(Date.now(), Date.parse(version) + 1)).toISOString();
      const { data: saved, error: conflict } = await db.from(table).update({
        progress: event.progress, blocked_until: event.blockedUntil, updated_at: stamp,
      }).eq('scraper_id', scraperId).eq('updated_at', version).select('updated_at').single();
      if (conflict || !validInstant(saved?.updated_at) || saved.updated_at === version) {
        throw new Error(`Could not save Ljusbutik checkpoint: ${conflict?.message || 'state changed concurrently'}`);
      }
      version = saved.updated_at;
    },
  };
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
  const adaptive = scraper.script_metadata?.catalog_plan === 'ljusbutik_v1' &&
    scraper.script_metadata?.adaptive_pacing === true;
  if (((adaptive || !preview) && !scoped) || (!preview && job.is_test_run !== false)) {
    throw new Error('Ljusbutik run has no verified owner, competitor or run mode');
  }
  const state = adaptive ? await loadPacing(db, job.scraper_id) : null;

  // Metadata previews can run before a competitor has been configured.
  // A real scrape must never silently fall back to a partial catalog.
  let catalog;
  if (scoped) {
    const { data, error } = await db.rpc('get_competitor_catalog_context', { p_scraper_id: job.scraper_id });
    if (!error && data?.version === 1 && Array.isArray(data.brands) &&
        Array.isArray(data.ownProducts) && Array.isArray(data.known) &&
        data.brands.length && data.ownProducts.length) {
      catalog = state ? { ...data, pacing: state.pacing, blockedUntil: state.blockedUntil } : data;
    } else if (!preview || adaptive) {
      throw new Error(`Could not load Ljusbutik catalog: ${error?.message || 'missing brands, own products or known URLs'}`);
    }
  }

  const checked = new Set<string>();
  let reportedChecks = 0;
  return {
    catalog,
    preview,
    // New product pages may all be unrelated to our assortment. Require both a
    // persisted final report and real URL checks before accepting zero prices.
    get discoveryComplete() {
      return reportedChecks > 0 && checked.size >= reportedChecks;
    },
    async recordCheckpoint(event: Checkpoint) {
      if (!state || event.type !== 'ljusbutik_checkpoint') throw new Error('Unexpected Ljusbutik checkpoint');
      if (!validProgress(event.progress) || (event.blockedUntil !== null && !validInstant(event.blockedUntil))) {
        throw new Error('Invalid Ljusbutik checkpoint');
      }
      if (preview) return;
      await state.save(event);
      const report = event.progress.report as { status?: string; checked?: number } | undefined;
      const count = report?.checked ?? 0;
      reportedChecks = report?.status === 'completed' && Number.isSafeInteger(count) ? count : 0;
    },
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
