import type { ChildProcess } from 'node:child_process';

type ScraperProcess = Pick<ChildProcess, 'kill' | 'exitCode' | 'signalCode'>;

// The stop endpoint and the timeout processor can finish a run independently.
// Once observed, a terminal state remains terminal even if a later read fails.
export class RunControl {
  private terminal = false;
  private pending?: Promise<void>;
  private poll?: NodeJS.Timeout;
  private forceKill?: NodeJS.Timeout;
  private child?: ScraperProcess;

  constructor(private readonly db: any, private readonly runId: string) {}

  get stopped() { return this.terminal; }

  async shouldStop(): Promise<boolean> {
    if (!this.terminal) {
      this.pending ??= this.readStatus().finally(() => { this.pending = undefined; });
      await this.pending;
    }
    return this.terminal;
  }

  private async readStatus() {
    try {
      const { data, error } = await this.db.from('scraper_runs').select('status')
        .eq('id', this.runId).single();
      if (error) throw new Error(error.message);
      if (['stopped', 'failed', 'completed', 'cancelled'].includes(data?.status)) {
        this.terminal = true;
        this.terminate();
      }
    } catch (error) {
      console.warn('Could not check scraper run status, will retry', this.runId, error);
    }
  }

  watch(child: ScraperProcess) {
    this.child = child;
    this.poll = setInterval(() => { void this.shouldStop(); }, 10_000);
  }

  terminate() {
    const child = this.child;
    if (!child || this.forceKill || child.exitCode !== null || child.signalCode !== null) return;
    this.forceKill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 2_000);
    child.kill('SIGTERM');
  }

  close() {
    clearInterval(this.poll);
    clearTimeout(this.forceKill);
    this.child = undefined;
  }
}

// A stop may arrive after the last poll but before this write. A conditional
// update also makes a retry after a lost response safe.
export async function finishClaim(db: any, runId: string, values: Record<string, unknown>) {
  for (let attempt = 1; ; attempt++) {
    try {
      const { data, error } = await db.from('scraper_runs').update(values)
        .eq('id', runId).eq('status', 'running').select('id');
      if (error) throw new Error(error.message);
      return data?.length === 1;
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
    }
  }
}
