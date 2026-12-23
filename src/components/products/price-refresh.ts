interface RefreshBaseline {
  previousCompletion: string | null;
  previousUpdate: string | null;
}

interface RefreshStatus {
  is_refreshing: boolean;
  last_refresh_completed_at: string | null;
  updated_at: string | null;
  last_error: string | null;
}

export function refreshState(previous: RefreshBaseline, status: RefreshStatus) {
  if (!status || typeof status.is_refreshing !== 'boolean') throw new Error('Missing refresh status.');
  if (status.is_refreshing) return 'pending';
  const changed = status.last_refresh_completed_at !== previous.previousCompletion;
  if (status.last_error && (changed || status.updated_at !== previous.previousUpdate)) return 'failed';
  if (changed && status.last_refresh_completed_at) return 'complete';
  return 'pending';
}
