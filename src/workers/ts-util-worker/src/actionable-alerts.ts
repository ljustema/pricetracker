const HOUR = 60 * 60 * 1000;
// Hourly runs may wait through a site cooldown and the overnight queue.
const HOURLY_GRACE_HOURS = 7;
const OVERDUE_HOURS = new Map([
  ['hourly', HOURLY_GRACE_HOURS], ['daily', 30], ['weekly', 7 * 24 + 6], ['monthly', 31 * 24 + 6],
]);
const GUARDED_REASONS = new Set([
  'conflicting_ean_for_sku_brand', 'conflicting_competitor_ean_sku',
  'held_competitor_identity', 'missing_brand', 'missing_competitor_brand',
]);
const MIN_REJECTIONS = 25;
const GUARDED_RATE = 0.02;

interface Run {
  id: string;
  http_status?: string | null;
  status: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  last_progress_update?: string | null;
  products: number | null;
}

// Supplied by operational_alert_sources, latest production run first.
export interface AlertSource {
  source_id: string;
  kind: 'scraper' | 'integration';
  name: string;
  frequency: string | null;
  catalog_plan: string | null;
  created_at: string;
  runs: Run[];
  rejections: Record<string, number>;
}

export interface AlertIssue {
  category: string;
  name: string;
  detail: string;
}

interface Assessment {
  issue?: AlertIssue;
  // A retry or grace period is neither a new incident nor a recovery.
  pending?: boolean;
}

export function assessSource(source: AlertSource, now: number): Assessment {
  const { name, frequency, runs: [latest, previous] } = source;
  const scraper = source.kind === 'scraper';
  const label = scraper ? 'Scraper' : 'Integration';
  const alert = (category: string, detail: string) => ({
    issue: { name, category: label + ' ' + category, detail },
  });
  const overdue = OVERDUE_HOURS.get(frequency ?? '');
  const last = latest?.completed_at || latest?.created_at || source.created_at;
  const elapsed = now - Date.parse(last);

  if (latest && ['running', 'initializing', 'pending', 'processing'].includes(latest.status)) {
    const progress = latest.last_progress_update || latest.started_at || latest.created_at;
    return now - Date.parse(progress) > 2 * HOUR
      ? alert('job stuck', 'The job has been open for over two hours. Check worker progress and the queue before restarting.')
      : { pending: true };
  }

  const empty = (run: Run) => run.status === 'completed' && run.products === 0 &&
    !(scraper && frequency === 'hourly' && source.catalog_plan === 'ljusbutik_v1');
  const failed = (run: Run) => run.status === 'failed' || empty(run);
  if (latest && failed(latest)) {
    if (frequency === 'hourly' && !(previous && failed(previous)) && elapsed < HOURLY_GRACE_HOURS * HOUR) {
      return { pending: true };
    }
    const cause = latest.http_status ? ' (' + latest.http_status + ')' : '';
    const nextStep = scraper
      ? 'Check the run log and source pages before retrying.'
      : 'Check feed availability and product mappings before retrying the import.';
    return empty(latest)
      ? alert('returned no products', 'The latest run finished with zero products. ' + nextStep)
      : alert('failed', 'The latest run failed' + cause + '. ' + nextStep);
  }

  if (overdue && elapsed > overdue * HOUR) {
    return alert('overdue', `No run in over ${overdue} hours. Check the schedule and worker queue.`);
  }
  if (!scraper || latest?.status !== 'completed') return {};

  let guarded = 0;
  let other = 0;
  const reasons = Object.entries(source.rejections);
  for (const [reason, count] of reasons) {
    if (GUARDED_REASONS.has(reason)) guarded += count;
    else other += count;
  }
  // product_count already includes rejected rows.
  const spike = guarded >= MIN_REJECTIONS && guarded > (latest.products ?? 0) * GUARDED_RATE;
  if (!spike && other < MIN_REJECTIONS) return {};
  const breakdown = reasons.filter(([reason]) => spike || !GUARDED_REASONS.has(reason))
    .sort((a, b) => b[1] - a[1]).map(([reason, count]) => `${count} ${reason}`).join(', ');
  return alert('rows rejected', `Latest run (${latest.products ?? 'unknown'} products) — ${breakdown}. Check the affected identifiers and field mappings before retrying.`);
}
