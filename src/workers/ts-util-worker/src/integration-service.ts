import type { SupabaseClient } from './integration-sync-service';

export async function updateIntegrationStatus(
  supabase: SupabaseClient,
  integrationId: string,
  userId: string,
  lastSyncStatus: 'success' | 'failed'
): Promise<void> {
  // The user can disable an integration while a long import is running.
  const now = new Date().toISOString();
  const { error } = await supabase
    .from('integrations')
    .update({ status: 'active', updated_at: now, last_sync_status: lastSyncStatus, last_sync_at: now })
    .eq('id', integrationId)
    .eq('user_id', userId)
    .eq('is_active', true);

  if (error) {
    console.error('Error updating integration status:', error);
    const errorMessage = error && typeof error === 'object' && 'message' in error ? (error as { message: string }).message : 'Unknown error';
    throw new Error(`Failed to update integration status: ${errorMessage}`);
  }
}
