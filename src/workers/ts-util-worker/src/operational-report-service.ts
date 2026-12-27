import { assessSource, type AlertSource } from './actionable-alerts';
import type { SupabaseClient } from '@supabase/supabase-js';

type ReportMode = 'disabled' | 'daily' | 'issues_only';

interface ReportSettings {
  user_id: string;
  operational_report_email: string | null;
  operational_report_mode: ReportMode;
}

interface Issue {
  category: string;
  name: string;
  detail: string;
  dailyNotes?: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const OVERDUE_MS = 30 * 60 * 60 * 1000;
const STUCK_MS = 2 * 60 * 60 * 1000;
const DAILY_REPORT_UTC_HOUR = 6;
const REJECTION_WARNING_THRESHOLD = 25;
const EAN_CONFLICT = 'conflicting_ean_for_sku_brand';
const ELSTORE_EAN_WARNING_RATE = 0.02;

type ReportRun = { status: string; created_at: string; completed_at?: string | null };

function failureStatus(failed: ReportRun, runs: ReportRun[]): string {
  const started = Date.parse(failed.created_at);
  const ended = Date.parse(failed.completed_at || failed.created_at);
  let recovered: ReportRun | undefined;
  let latestFailure = started;
  for (const run of runs) {
    const created = Date.parse(run.created_at);
    if (!(created > started)) continue;
    if (run.status === 'failed') latestFailure = Math.max(latestFailure, created);
    if (run.status === 'completed' && Date.parse(run.completed_at || run.created_at) > ended &&
        (!recovered || created > Date.parse(recovered.created_at))) recovered = run;
  }
  if (!recovered) return 'Unresolved. No later successful run was recorded.';
  const completed = recovered.completed_at
    ? ' at ' + new Date(recovered.completed_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';
  const note = `A later run completed${completed}.`;
  return latestFailure > Date.parse(recovered.created_at)
    ? note + ' A newer failure remains unresolved.'
    : 'Recovered. ' + note;
}

const rejectionReasons = new Map([
  ['conflicting_competitor_ean_sku', 'The EAN and SKU identified different products.'],
  ['held_competitor_identity', 'The price stayed on hold because the product match could not be verified.'],
  ['missing_brand', 'The SKU had no brand and no usable EAN.'],
  ['missing_competitor_brand', 'No product matched and no brand was available to create one.'],
  [EAN_CONFLICT, 'The EAN differed from the one already recorded for this SKU and brand.'],
]);

function isElstore(url: string): boolean {
  try {
    const { hostname } = new URL(url.includes('://') ? url : `https://${url}`);
    return hostname === 'elstore.se' || hostname === 'www.elstore.se';
  } catch {
    return false;
  }
}

export class OperationalReportService {
  private isRunning = false;

  constructor(private readonly supabase: SupabaseClient) {}

  async run(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      const { data, error } = await this.supabase
        .from('user_settings')
        .select('user_id, operational_report_email, operational_report_mode')
        .neq('operational_report_mode', 'disabled')
        .not('operational_report_email', 'is', null);
      if (error) throw new Error(`Failed to load report settings: ${error.message}`);
      for (const settings of (data || []) as ReportSettings[]) await this.processUser(settings);
    } catch (error) {
      console.error('[OperationalReports] Report check failed:', error);
    } finally {
      this.isRunning = false;
    }
  }

  private async processUser(settings: ReportSettings): Promise<void> {
    if (!settings.operational_report_email || settings.operational_report_mode === 'disabled') return;
    const now = new Date();
    const reportDate = now.toISOString().slice(0, 10);
    if (settings.operational_report_mode === 'daily') {
      if (now.getUTCHours() >= DAILY_REPORT_UTC_HOUR) {
        const summary = await this.buildSummary(settings.user_id);
        await this.deliver(settings, 'daily', reportDate, '', this.renderReport(summary));
      }
      return;
    }

    const { data: open, error: loadError } = await this.supabase.from('operational_report_deliveries')
      .select('id, issue_signature, status').eq('user_id', settings.user_id)
      .eq('report_type', 'issues').is('resolved_at', null);
    if (loadError) throw new Error(loadError.message);
    const { data, error } = await this.supabase.rpc('operational_alert_sources', { p_user_id: settings.user_id });
    if (error || !Array.isArray(data)) throw new Error(error?.message || 'Missing alert snapshot');

    const unresolved = new Set<string>();
    for (const source of data as AlertSource[]) {
      const prefix = source.kind + '/' + source.source_id + '/';
      const { issue, pending } = assessSource(source, now.getTime());
      if (pending) {
        // Keep the existing incident open until we know the retry outcome.
        for (const row of open || []) {
          if (row.issue_signature.startsWith(prefix)) unresolved.add(row.issue_signature);
        }
      }
      if (!issue) continue;
      const signature = prefix + issue.category;
      unresolved.add(signature);
      if (open?.some(row => row.issue_signature === signature && row.status !== 'failed')) continue;
      const runId = source.runs[0]?.id;
      const path = source.kind === 'integration' ? 'integrations' : runId
        ? `scrapers/${encodeURIComponent(source.source_id)}/run?runId=${encodeURIComponent(runId)}`
        : 'scrapers';
      const html = `<h1>PriceTracker operations warning</h1>
        <h2>${this.escape(issue.name)}</h2><p><strong>${this.escape(issue.category)}</strong></p>
        <p>${this.escape(issue.detail)}</p>
        <p><a href="https://www.pricetracker.se/app-routes/${path}">Review in PriceTracker</a></p>`;
      await this.deliver(settings, 'issues', reportDate, signature, html);
    }

    const resolved = (open || []).filter(row => !unresolved.has(row.issue_signature));
    if (resolved.length) {
      const { error: closeError } = await this.supabase.from('operational_report_deliveries')
        .update({ resolved_at: now.toISOString() }).eq('user_id', settings.user_id)
        .in('id', resolved.map(row => row.id)).is('resolved_at', null);
      if (closeError) throw new Error(closeError.message);
    }
  }

  // Use one query for count and sample so they always describe the same rows.
  private async rejections(scraperId: string, since: string, group: 'all' | 'ean' | 'other', daily = false) {
    let query = this.supabase.from('scraper_run_rejections')
      .select('reason, sample_name', { count: 'exact' })
      .eq('scraper_id', scraperId)
      .gte('rejected_at', since);
    if (group === 'ean') query = query.eq('reason', EAN_CONFLICT);
    if (group === 'other') query = query.neq('reason', EAN_CONFLICT);
    const limit = daily && group === 'other' ? 1000 : 1;
    const { count, data, error } = await query.order('rejected_at', { ascending: false }).limit(limit);
    if (error) throw new Error(error.message);
    const reasons = new Map<string, number>();
    if (daily && count && count >= REJECTION_WARNING_THRESHOLD) {
      // The EAN group contains one reason by definition. Never extrapolate
      // from a truncated sample of the other group.
      if (group === 'ean') reasons.set(EAN_CONFLICT, count);
      if (group === 'other' && data?.length === count) {
        for (const row of data) reasons.set(row.reason, (reasons.get(row.reason) || 0) + 1);
      }
    }
    const dailyNotes = [...reasons].sort((a, b) => b[1] - a[1])
      .map(([reason, n]) => `${n} ${n === 1 ? 'row' : 'rows'}. ${rejectionReasons.get(reason) ?? reason}`);
    return { count: count ?? 0, sample: data?.[0], dailyNotes };
  }

  private async buildSummary(userId: string) {
    const since = new Date(Date.now() - DAY_MS).toISOString();
    const [scrapersResult, scraperRunsResult, integrationsResult, integrationRunsResult] = await Promise.all([
      this.supabase.from('scrapers').select('id, name, url, last_run').eq('user_id', userId).eq('is_active', true),
      this.supabase.from('scraper_runs').select('scraper_id, status, product_count, error_message, created_at, completed_at, is_test_run').eq('user_id', userId).gte('created_at', since),
      this.supabase.from('integrations').select('id, name, last_sync_at').eq('user_id', userId).eq('is_active', true),
      this.supabase.from('integration_runs').select('integration_id, status, error_message, created_at, completed_at, configuration').eq('user_id', userId).gte('created_at', since),
    ]);
    for (const result of [scrapersResult, scraperRunsResult, integrationsResult, integrationRunsResult]) {
      if (result.error) throw new Error(result.error.message);
    }

    const scrapers = scrapersResult.data || [];
    const scraperRuns = (scraperRunsResult.data || []).filter(run => !run.is_test_run);
    const integrations = integrationsResult.data || [];
    const integrationRuns = (integrationRunsResult.data || []).filter(run => !run.configuration?.is_test_run);
    const issues: Issue[] = [];
    const now = Date.now();
    const scraperRejectionSummaries = await Promise.all(scrapers.map(async (scraper: { id: string; name: string; url: string }) => {
      if (!isElstore(scraper.url)) return [{ scraper, ...await this.rejections(scraper.id, since, 'all') }];

      // Rejections have no run ID. Include retries and partial runs in the same 24h window.
      // product_count already includes rejected rows. If unavailable, keep the count alarm.
      let products = 0;
      for (const run of scraperRuns) {
        if (run.scraper_id === scraper.id) products += run.product_count ?? 0;
      }
      const [other, conflicts] = await Promise.all([
        this.rejections(scraper.id, since, 'other', true),
        this.rejections(scraper.id, since, 'ean', true),
      ]);
      const groups = [{ scraper, ...other }];
      if (conflicts.count > products * ELSTORE_EAN_WARNING_RATE) groups.push({ scraper, ...conflicts });
      return groups;
    }));

    for (const item of scrapers) {
      if (!item.last_run || now - new Date(item.last_run).getTime() > OVERDUE_MS) {
        issues.push({ category: 'Scraper not running', name: item.name, detail: this.describeLastRun(item.last_run) });
      }
    }
    for (const run of scraperRuns) {
      const name = this.lookupName(scrapers, run.scraper_id);
      if (run.status === 'failed') issues.push({
        category: 'Scraper failed', name, detail: run.error_message || 'Unknown error',
        dailyNotes: [failureStatus(run, scraperRuns.filter(item => item.scraper_id === run.scraper_id))],
      });
      else if (['pending', 'initializing', 'running'].includes(run.status) && now - new Date(run.created_at).getTime() > STUCK_MS) {
        issues.push({ category: 'Scraper job stuck', name, detail: `Status: ${run.status}` });
      }
    }
    for (const rejectionSummary of scraperRejectionSummaries.flat()) {
      if (rejectionSummary.count >= REJECTION_WARNING_THRESHOLD) {
        const sample = rejectionSummary.sample;
        const reason = sample?.reason ? ` Sample reason: ${sample.reason}.` : '';
        const sampleName = sample?.sample_name ? ` Sample: ${sample.sample_name}.` : '';
        issues.push({
          category: 'Scraper rows rejected',
          name: rejectionSummary.scraper.name,
          dailyNotes: rejectionSummary.dailyNotes,
          detail: `${rejectionSummary.count} scraped rows were rejected in the last 24 hours.${reason}${sampleName}`,
        });
      }
    }
    for (const item of integrations) {
      if (!item.last_sync_at || now - new Date(item.last_sync_at).getTime() > OVERDUE_MS) {
        issues.push({ category: 'Integration not running', name: item.name, detail: this.describeLastRun(item.last_sync_at) });
      }
    }
    for (const run of integrationRuns) {
      const name = this.lookupName(integrations, run.integration_id);
      if (run.status === 'failed') issues.push({
        category: 'Integration failed', name, detail: run.error_message || 'Unknown error',
        dailyNotes: [failureStatus(run, integrationRuns.filter(item => item.integration_id === run.integration_id))],
      });
      else if (['pending', 'initializing', 'running', 'processing'].includes(run.status) && now - new Date(run.created_at).getTime() > STUCK_MS) {
        issues.push({ category: 'Integration job stuck', name, detail: `Status: ${run.status}` });
      }
    }
    return { scrapers, scraperRuns, integrations, integrationRuns, issues };
  }

  private async deliver(settings: ReportSettings, reportType: 'daily' | 'issues', reportDate: string, signature: string, html: string): Promise<void> {
    const { data, error } = await this.supabase.from('operational_report_deliveries').insert({
      user_id: settings.user_id, report_type: reportType, report_date: reportDate,
      issue_signature: signature, recipient_email: settings.operational_report_email, status: 'pending',
    }).select('id').single();
    let deliveryId = data?.id;
    if (error) {
      if (error.code === '23505') {
        let existingQuery = this.supabase.from('operational_report_deliveries')
          .select('id, status')
          .eq('user_id', settings.user_id)
          .eq('report_type', reportType);
        existingQuery = reportType === 'daily'
          ? existingQuery.eq('report_date', reportDate)
          : existingQuery.eq('issue_signature', signature).is('resolved_at', null);
        const { data: existing, error: existingError } = await existingQuery.maybeSingle();
        if (existingError) throw new Error(`Failed to load report delivery: ${existingError.message}`);
        if (!existing || existing.status !== 'failed') return;
        deliveryId = existing.id;
        const { data: claimed, error: claimError } = await this.supabase.from('operational_report_deliveries')
          .update({ status: 'pending', error_message: null })
          .eq('id', deliveryId).eq('status', 'failed').is('resolved_at', null).select('id').maybeSingle();
        if (claimError) throw new Error(claimError.message);
        if (!claimed) return;
      } else {
        throw new Error(`Failed to create report delivery: ${error.message}`);
      }
    }

    const result = await this.sendEmail(
      settings.operational_report_email!,
      reportType === 'issues' ? 'PriceTracker warning: scraper or integration issue' : 'PriceTracker daily operations report',
      html
    );
    const { error: updateError } = await this.supabase.from('operational_report_deliveries').update({
      status: result.ok ? 'sent' : 'failed', sent_at: result.ok ? new Date().toISOString() : null, error_message: result.error || null,
    }).eq('id', deliveryId);
    if (updateError) throw new Error(updateError.message);
  }

  private async sendEmail(to: string, subject: string, html: string): Promise<{ ok: boolean; error?: string }> {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return { ok: false, error: 'RESEND_API_KEY is not configured for the utility worker' };
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: `PriceTracker <${process.env.RESEND_FROM_EMAIL || 'noreply@pricetracker.se'}>`, to: [to], subject, html }),
      });
      return response.ok ? { ok: true } : { ok: false, error: `Resend returned ${response.status}: ${await response.text()}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private renderReport(summary: Awaited<ReturnType<OperationalReportService['buildSummary']>>): string {
    const issues = summary.issues.length
      ? `<h2>Warnings</h2><ul>${summary.issues.map(issue => {
        const notes = issue.dailyNotes?.length
          ? `<ul>${issue.dailyNotes.map(note => `<li>${this.escape(note)}</li>`).join('')}</ul>` : '';
        return `<li><strong>${this.escape(issue.category)}:</strong> ${this.escape(issue.name)} - ${this.escape(issue.detail)}${notes}</li>`;
      }).join('')}</ul>`
      : '<p>No scraper or integration issues detected.</p>';
    return `<h1>PriceTracker daily operations report</h1>
      <p>Summary for the last 24 hours:</p><ul>
      <li>Active scrapers: ${summary.scrapers.length}</li><li>Completed scraper runs: ${summary.scraperRuns.filter((run: { status: string }) => run.status === 'completed').length}</li>
      <li>Active integrations: ${summary.integrations.length}</li><li>Completed integration runs: ${summary.integrationRuns.filter((run: { status: string }) => run.status === 'completed').length}</li>
      </ul>${issues}`;
  }

  private lookupName(items: Array<{ id: string; name: string }>, id: string): string {
    return items.find(item => item.id === id)?.name || id;
  }
  private describeLastRun(value: string | null): string {
    return value ? `Last run: ${new Date(value).toISOString()}` : 'No run recorded';
  }
  private escape(value: string): string {
    return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
  }
}
