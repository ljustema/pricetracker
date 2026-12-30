export interface CatalogJob {
  id: string;
  scraper_id: string;
  user_id: string;
  fetched_competitor_id: string | null;
  is_test_run: boolean | null;
  is_validation_run?: boolean | null;
}

export interface CatalogScraper {
  user_id: string;
  competitor_id: string | null;
  supplier_id: string | null;
  script_metadata?: { catalog_plan?: string; adaptive_pacing?: boolean };
}

// The table and event names come from these fixed profiles, never from stdout.
const profiles = {
  ljusbutik: {
    name: 'Ljusbutik',
    article: /^https:\/\/www\.ljusbutik\.se\/sv\/articles\/\d+\.\d+\.\d+\/[A-Za-z0-9_-]+$/,
  },
  bright123: {
    name: 'Bright123',
    article: /^https:\/\/www\.bright123\.se\/sv\/articles\/\d+\.\d+\.\d+\/[A-Za-z0-9_-]+$/,
  },
};
type Site = keyof typeof profiles;

interface Checkpoint {
  type: string;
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

function validProgress(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Buffer.byteLength(JSON.stringify(value), 'utf8') <= 1024 * 1024;
}

async function loadPacing(db: any, scraperId: string, site: Site) {
  const { name } = profiles[site];
  const table = `${site}_collection_state`;
  const { data, error } = await db.from(table).select('progress,blocked_until,updated_at')
    .eq('scraper_id', scraperId).single();
  if (error || !data || !validProgress(data.progress) || !validInstant(data.updated_at) ||
      (site === 'bright123' && data.progress.version !== 1) ||
      (data.blocked_until !== null && !validInstant(data.blocked_until))) {
    throw new Error(`Could not load ${name} pacing: ${error?.message || 'missing or invalid state'}`);
  }
  if (data.blocked_until && Date.parse(data.blocked_until) > Date.now()) {
    throw new Error(`${name} requests paused until ${data.blocked_until}`);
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
        throw new Error(`Could not save ${name} checkpoint: ${conflict?.message || 'state changed concurrently'}`);
      }
      version = saved.updated_at;
    },
  };
}

export async function loadPacedPlan(site: Site, job: CatalogJob, scraper: CatalogScraper, db: any) {
  const { name, article } = profiles[site];
  const bright = site === 'bright123';
  const preview = job.is_test_run === true || job.is_validation_run === true;
  const userId = job.user_id;
  const competitorId = job.fetched_competitor_id;
  const scoped = userId && userId === scraper.user_id && competitorId &&
    competitorId === scraper.competitor_id && !scraper.supplier_id;
  const adaptive = scraper.script_metadata?.catalog_plan === (bright ? 'bright123_v2' : 'ljusbutik_v1') &&
    scraper.script_metadata?.adaptive_pacing === true;
  if (bright && (typeof job.id !== 'string' || !job.id.trim())) throw new Error('Missing Bright123 job ID');
  if (bright && !adaptive) throw new Error('Bright123 v2 requires adaptive pacing');
  if (((adaptive || !preview) && !scoped) || (!preview && job.is_test_run !== false)) {
    throw new Error(`${name} run has no verified owner, competitor or run mode`);
  }
  const state = adaptive ? await loadPacing(db, job.scraper_id, site) : null;

  // Metadata previews can run before a competitor has been configured.
  // A real scrape must never silently fall back to a partial catalog.
  let catalog;
  if (scoped) {
    const { data, error } = await db.rpc('get_competitor_catalog_context', { p_scraper_id: job.scraper_id });
    if (!error && data?.version === 1 && Array.isArray(data.brands) &&
        Array.isArray(data.ownProducts) && Array.isArray(data.known) &&
        data.brands.length && data.ownProducts.length &&
        (!bright || (data.urlChecks === true && Array.isArray(data.seen) &&
          [...data.known, ...data.seen].every(row => typeof row?.url === 'string' && row.url)))) {
      catalog = state ? { ...data, pacing: state.pacing, blockedUntil: state.blockedUntil } : data;
    } else if (!preview || adaptive) {
      throw new Error(`Could not load ${name} catalog: ${error?.message || 'missing brands, own products or known URLs'}`);
    }
  }

  const checked = new Set<string>();
  let reportedChecks = 0;
  let reportedPrices = 0;
  return {
    name,
    adaptive,
    catalog,
    preview,
    // New product pages may all be unrelated to our assortment. Require both a
    // persisted final report and real URL checks before accepting zero prices.
    discoveryComplete(savedPrices: number) {
      return reportedChecks > 0 && (bright
        ? checked.size === reportedChecks && savedPrices === reportedPrices
        : checked.size >= reportedChecks);
    },
    async recordCheckpoint(event: Checkpoint, savedPrices?: number) {
      if (!state || event.type !== `${site}_checkpoint`) throw new Error(`Unexpected ${name} checkpoint`);
      // Bind the snapshot to this claim even if the script echoes its previous runId.
      const progress = bright ? { ...event.progress, runId: job.id } : event.progress;
      if (!validProgress(progress) || (event.blockedUntil !== null && !validInstant(event.blockedUntil))) {
        throw new Error(`Invalid ${name} checkpoint`);
      }
      const report = progress.report as { status?: string; checked?: number; prices?: number } | undefined;
      if (bright && (progress.version !== 1 || !report ||
          !['running', 'completed', 'failed'].includes(report.status ?? '') ||
          typeof report.checked !== 'number' || !Number.isSafeInteger(report.checked) || report.checked < 0 ||
          typeof report.prices !== 'number' || !Number.isSafeInteger(report.prices) || report.prices < 0 ||
          report.prices > report.checked)) {
        throw new Error('Invalid Bright123 checkpoint report');
      }
      if (preview) return;
      // Do not advance the queue on an incomplete success. A failure or pause
      // still has to persist even if some observations were lost.
      if (bright && report?.status === 'completed' &&
          (!checked.size || checked.size !== report.checked || savedPrices !== report.prices)) {
        throw new Error('Bright123 checkpoint does not match saved URL checks and prices');
      }
      await state.save({ ...event, progress });
      reportedPrices = report?.prices ?? 0;
      const count = report?.checked ?? 0;
      reportedChecks = report?.status === 'completed' && Number.isSafeInteger(count) ? count : 0;
    },
    async recordChecks(event: { type: string; urls: unknown }) {
      const { urls } = event;
      if (event.type !== `${site}_url_checks` || !Array.isArray(urls) || urls.length < 1 || urls.length > 100 ||
          !urls.every(url => typeof url === 'string' && article.test(url))) {
        throw new Error(`Invalid ${name} URL check event (expected 1–100 canonical article URLs)`);
      }
      if (preview) return;
      const fresh = [...new Set<string>(urls)].filter(url => !checked.has(url));
      if (!fresh.length) return;
      const checkedAt = new Date().toISOString();
      const { error } = await db.from('competitor_url_checks').upsert(fresh.map(url => ({
        user_id: userId, competitor_id: competitorId, url, last_checked_at: checkedAt,
      })), { onConflict: 'user_id,competitor_id,url' });
      if (error) throw new Error(`Could not save ${name} URL checks: ${error.message}`);
      for (const url of fresh) checked.add(url);
    },
  };
}
