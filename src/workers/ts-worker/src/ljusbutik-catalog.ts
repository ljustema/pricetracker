import { CatalogJob, CatalogScraper, loadPacedPlan } from './paced-catalog';

export function loadLjusbutikPlan(job: CatalogJob, scraper: CatalogScraper, db: any): ReturnType<typeof loadPacedPlan> {
  return loadPacedPlan('ljusbutik', job, scraper, db);
}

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
