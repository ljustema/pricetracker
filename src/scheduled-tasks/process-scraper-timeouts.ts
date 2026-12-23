/**
 * Scheduled task to process scraper run timeouts
 * This function checks for scraper runs that have exceeded their timeout period
 * and marks them as failed.
 */

import { createSupabaseAdminClient } from '@/lib/supabase/server';
import logger from '@/lib/utils/logger';

const CONTEXT = 'SCHEDULED:process-scraper-timeouts';

export async function processScraperTimeouts() {
  logger.info(CONTEXT, 'Starting scheduled task to process scraper timeouts');

  // Use the same atomic timeout policy as the admin action. A queued job
  // has no execution deadline until the worker claims it.
  const { data: count, error } = await createSupabaseAdminClient().rpc('process_scraper_timeouts');
  if (error) {
    logger.error(CONTEXT, 'Timeout processing failed', error);
    throw error;
  }
  logger.info(CONTEXT, `Timed out ${count} running jobs`);
}

// If this file is executed directly (e.g., via cron job)
if (require.main === module) {
  processScraperTimeouts()
    .then(() => {
      console.log('Timeout processing completed');
      process.exit(0);
    })
    .catch(error => {
      console.error('Error processing timeouts:', error);
      process.exit(1);
    });
}
