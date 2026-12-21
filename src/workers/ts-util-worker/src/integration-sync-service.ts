import { updateIntegrationStatus } from './integration-service';
import { randomUUID } from 'node:crypto';
import { insertGoogleFeedRows } from './google-feed-stage';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

interface SyncResult {
  success: boolean;
  productsProcessed: number;
  productsUpdated: number | null;
  productsCreated: number | null;
  errorMessage?: string;
  logDetails?: Record<string, unknown>[];
}

interface SupabaseError {
  message: string;
  [key: string]: unknown;
}

// 57014 alone also covers manual cancellation. Never assume a gateway timeout
// rolled back a transaction, especially one that removes absent products.
function statementTimedOut(error: SupabaseError): boolean {
  return error.code === '57014' && /statement timeout/i.test(error.message);
}

interface FeedProgress {
  processed: number;
  limit: number;
  lastLogWrite: number;
}

interface DatabaseResponse<T = unknown> {
  data: T | null;
  error: SupabaseError | null;
  count?: number | null;
}

interface SupabaseQueryBuilder {
  select: (
    columns?: string,
    options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }
  ) => SupabaseQueryBuilder;
  insert: (data: unknown) => SupabaseQueryBuilder;
  update: (data: Record<string, unknown>) => SupabaseQueryBuilder;
  delete: () => SupabaseQueryBuilder;
  eq: (column: string, value: unknown) => SupabaseQueryBuilder;
  in: (column: string, values: readonly unknown[]) => SupabaseQueryBuilder;
  gte: (column: string, value: unknown) => SupabaseQueryBuilder;
  lt: (column: string, value: unknown) => SupabaseQueryBuilder;
  limit: (count: number) => SupabaseQueryBuilder;
  range: (from: number, to: number) => SupabaseQueryBuilder;
  single: () => Promise<DatabaseResponse>;
  then: (callback: (result: DatabaseResponse) => void) => Promise<void>;
  catch: (callback: (error: unknown) => void) => Promise<void>;
}

export interface SupabaseClient {
  from: (table: string) => SupabaseQueryBuilder;
  rpc: (fn: string, params?: Record<string, unknown>) => Promise<DatabaseResponse>;
}

interface Integration {
  id: string;
  platform: string;
  api_url: string;
  api_key: string;
  configuration?: {
    activeOnly?: boolean;
    selectiveImport?: {
      enabled?: boolean;
      fields?: {
        name?: boolean;
        sku?: boolean;
        ean?: boolean;
        brand?: boolean;
        image_url?: boolean;
        currency_code?: boolean;
        url?: boolean;
        our_retail_price?: boolean;
        our_wholesale_price?: boolean;
        stock_status?: boolean;
        availability_date?: boolean;
        raw_data?: boolean;
      };
    };
  };
}

export class IntegrationSyncService {
  private userId: string;
  private integrationId: string;
  private runId: string;
  private supabase: SupabaseClient;
  private logs: Record<string, unknown>[] = [];
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private seenProductKeys = new Set<string>();
  private feed: FeedProgress | null = null;
  // Postgres-side timestamp captured at sync start; used to attribute created/updated rows
  // to this run without being affected by client/server clock drift.
  private runStartedAt: string | null = null;

  constructor(userId: string, integrationId: string, runId: string, supabase: SupabaseClient) {
    this.userId = userId;
    this.integrationId = integrationId;
    this.runId = runId;
    this.supabase = supabase;
  }

  private normalizeIdentityValue(value: unknown): string {
    return String(value ?? '').trim().toLowerCase();
  }

  private getProductIdentityKey(product: { ean?: unknown; sku?: unknown; brand?: unknown }): string | null {
    const ean = this.normalizeIdentityValue(product.ean);
    if (ean) {
      return `ean:${ean}`;
    }

    const sku = this.normalizeIdentityValue(product.sku);
    const brand = this.normalizeIdentityValue(product.brand);
    if (sku && brand) {
      return `sku-brand:${sku}:${brand}`;
    }

    return null;
  }

  private filterDuplicateStagedProducts<T extends { ean?: unknown; sku?: unknown; brand?: unknown }>(
    products: T[],
    context: string
  ): T[] {
    const uniqueProducts: T[] = [];
    let duplicateCount = 0;

    for (const product of products) {
      const key = this.getProductIdentityKey(product);

      if (key && this.seenProductKeys.has(key)) {
        duplicateCount++;
        continue;
      }

      if (key) {
        this.seenProductKeys.add(key);
      }
      uniqueProducts.push(product);
    }

    if (duplicateCount > 0) {
      this.log('warn', 'DUPLICATE_PRODUCTS_SKIPPED',
        `Skipped ${duplicateCount} duplicate product row(s) in ${context}`);
    }

    return uniqueProducts;
  }

  /**
   * Count products inserted by this run (created_at >= runStartedAt).
   * Uses an exact head count to avoid the PostgREST default 1000-row cap.
   */
  private async countCreatedSinceRunStart(): Promise<number> {
    if (!this.runStartedAt) return 0;
    const { count, error } = await this.supabase
      .from('products')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', this.userId)
      .gte('created_at', this.runStartedAt);
    if (error) {
      this.log('warn', 'STATS_CREATED_COUNT_ERROR', `Failed to count created products: ${error.message}`);
      return 0;
    }
    return count || 0;
  }

  /**
   * Count products updated (but not created) by this run: updated_at within window
   * AND created_at strictly before the window started.
   */
  private async countUpdatedSinceRunStart(): Promise<number> {
    if (!this.runStartedAt) return 0;
    const { count, error } = await this.supabase
      .from('products')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', this.userId)
      .gte('updated_at', this.runStartedAt)
      .lt('created_at', this.runStartedAt);
    if (error) {
      this.log('warn', 'STATS_UPDATED_COUNT_ERROR', `Failed to count updated products: ${error.message}`);
      return 0;
    }
    return count || 0;
  }

  // finalize_google_feed stamps each distinct matched product with this run's
  // started_at. A tenant-wide updated_at range also counts concurrent scrapers.
  private async recordGoogleFeedStats(result: SyncResult, matched?: number): Promise<void> {
    try {
      if (!this.runStartedAt || !matched || !Number.isSafeInteger(matched) || matched < 0 || matched > result.productsProcessed) {
        throw new Error('Invalid matched product count or start time');
      }
      const { count, error } = await this.supabase.from('products')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', this.userId)
        .eq('last_integration_sync_at', this.runStartedAt)
        .gte('created_at', this.runStartedAt);
      if (error) throw new Error(error.message);
      if (count == null || count < 0 || count > matched) throw new Error('Invalid created product count');
      result.productsCreated = count;
      result.productsUpdated = matched - count;
      this.log('info', 'FINAL_STATS',
        `Final stats: Processed: ${result.productsProcessed}, Created: ${count}, Updated: ${result.productsUpdated}`);
    } catch (error) {
      // Finalization has already committed. Leave the split unknown rather than
      // inventing counts or replaying a successful import after a read failure.
      this.log('warn', 'FEED_STATS_ERROR', `Google Feed statistics unavailable: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Start a heartbeat to keep the progress timestamp updated
   */
  private startHeartbeat(): void {
    // Update progress every 30 seconds to prevent stall detection
    this.heartbeatInterval = setInterval(async () => {
      try {
        await this.supabase
          .from('integration_runs')
          .update({ last_progress_update: new Date().toISOString() })
          .eq('id', this.runId);
      } catch (error) {
        console.error('Heartbeat update failed:', error);
      }
    }, 30000); // 30 seconds
  }

  /**
   * Stop the heartbeat
   */
  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  /**
   * Log a message during the sync process
   */
  private log(level: string, phase: string, message: string, data?: unknown): void {
    const logEntry = {
      timestamp: new Date().toISOString(),
      level,
      phase,
      message,
      data: data || null,
    };

    console.log(`[${level.toUpperCase()}] [${phase}] ${message}`, data || '');
    this.logs.push(logEntry);

    // Persist Google Feed snapshots with progress, instead of racing multiple
    // full-log writes per batch. The last success message follows the status.
    if (this.feed && phase !== 'SYNC_COMPLETE') return;

    // Update the run log in the database
    this.supabase
      .from('integration_runs')
      .update({
        log_details: this.logs,
      })
      .eq('id', this.runId)
      .then(() => {})
      .catch((error: unknown) => {
        console.error('Error updating run logs:', error);
      });
  }

  /**
   * Update the status of the integration run with retry logic
   */
  private async updateRunStatus(
    status: 'processing' | 'completed' | 'failed',
    stats?: {
      productsProcessed?: number;
      productsUpdated?: number | null;
      productsCreated?: number | null;
    },
    errorMessage?: string
  ): Promise<void> {
    const updateData: Record<string, unknown> = { status };

    if (status === 'processing') {
      // Keep the original Postgres precision for the Google Feed finalization marker.
      if (!stats) updateData.started_at = this.runStartedAt ?? new Date().toISOString();
      else if (!this.feed) updateData.started_at = new Date().toISOString();
      // Initialize last_progress_update when starting processing
      updateData.last_progress_update = new Date().toISOString();
    } else if (status === 'completed' || status === 'failed') {
      updateData.completed_at = new Date().toISOString();
    }

    if (stats) {
      if (stats.productsProcessed !== undefined) {
        updateData.products_processed = stats.productsProcessed;
        // Always update progress timestamp when products_processed changes
        updateData.last_progress_update = new Date().toISOString();
      }
      if (stats.productsUpdated !== undefined) {
        updateData.products_updated = stats.productsUpdated;
      }
      if (stats.productsCreated !== undefined) {
        updateData.products_created = stats.productsCreated;
      }
    }

    if (errorMessage) {
      updateData.error_message = errorMessage;
    }

    if (this.feed && (status !== 'processing' || Date.now() - this.feed.lastLogWrite >= 30000)) {
      updateData.log_details = this.logs.slice();
      this.feed.lastLogWrite = Date.now();
    }

    // Retry logic for database updates
    let retryCount = 0;
    const maxRetries = 3;

    while (retryCount < maxRetries) {
      try {
        const { error } = await this.supabase
          .from('integration_runs')
          .update(updateData)
          .eq('id', this.runId);

        if (!error) {
          // Success, break out of retry loop
          break;
        }

        console.error(`Error updating run status (attempt ${retryCount + 1}):`, error);

        if (retryCount === maxRetries - 1) {
          // Last attempt failed, throw error
          const errorMessage = error && typeof error === 'object' && 'message' in error ? (error as { message: string }).message : 'Unknown error';
          throw new Error(`Failed to update run status after ${maxRetries} attempts: ${errorMessage}`);
        }

        retryCount++;
        // Wait before retrying (exponential backoff)
        await new Promise(resolve => setTimeout(resolve, Math.pow(2, retryCount) * 1000));

      } catch (error) {
        if (retryCount === maxRetries - 1) {
          throw error;
        }
        retryCount++;
        await new Promise(resolve => setTimeout(resolve, Math.pow(2, retryCount) * 1000));
      }
    }
  }

  /**
   * Execute the sync process for a Prestashop integration using the staged approach
   */
  private async syncPrestashop(integration: Integration): Promise<SyncResult> {
    let productsProcessed = 0;
    let productsUpdated = 0;
    let productsCreated = 0;

    // Import the PrestashopClient dynamically
    const { PrestashopClient } = await import('./prestashop-client');

    // Initialize the Prestashop client
    const client = new PrestashopClient(integration.api_url, integration.api_key);

    // Test the connection
    this.log('info', 'API_CONNECTION', 'Testing API connection');
    const connectionTest = await client.testConnection();
    if (!connectionTest) {
      throw new Error('Failed to connect to Prestashop API');
    }
    this.log('info', 'API_CONNECTION', 'API connection successful');

    // Fetch and process products from Prestashop in batches
    this.log('info', 'FETCH_PRODUCTS', 'Fetching and processing products from Prestashop in batches');

    // Check if we should only import active products
    const activeOnly = integration.configuration?.activeOnly !== false; // Default to true if not specified
    this.log('info', 'FETCH_CONFIG', `Only importing active products: ${activeOnly}`);

    // Define batch size for processing
    const batchSize = 100;
    let totalProductsProcessed = 0;
    let batchNumber = 0;
    let totalBatches = 0; // This will be updated when we know the total count

    // Use the fetchProductsInBatches method with better error handling
    try {
      await client.fetchProductsInBatches({
        batchSize,
        onBatchReceived: async (productBatch, currentPage, totalPages) => {
          // Update total batches estimate if this is the first batch
          if (batchNumber === 0 && totalPages > 0) {
            // Rough estimate of total batches based on pages and average batch size
            totalBatches = totalPages;
            this.log('info', 'FETCH_ESTIMATE', `Estimated total batches: ~${totalBatches} (based on ${totalPages} pages)`);
          }

          batchNumber++;
          this.log('info', 'BATCH_RECEIVED', `Received batch ${batchNumber} with ${productBatch.length} products (page ${currentPage}/${totalPages})`);

          // Process this batch immediately
          const stagedCount = await this.processProductBatch(productBatch, batchNumber, totalBatches || '?', integration);

          totalProductsProcessed += stagedCount;

          // Update the run status with progress more frequently to prevent stall detection
          try {
            await this.updateRunStatus('processing', { productsProcessed: totalProductsProcessed });
            this.log('info', 'PROGRESS_UPDATE', `Updated progress: ${totalProductsProcessed} products processed`);
          } catch (error) {
            // Log but don't fail the entire process if progress update fails
            this.log('error', 'PROGRESS_UPDATE_ERROR', `Failed to update progress: ${error instanceof Error ? error.message : 'Unknown error'}`);
          }
        },
        onProgress: (current, total) => {
          this.log('info', 'FETCH_PROGRESS', `Fetching page ${current} of ${total}`);

          // Update progress timestamp during API fetching to prevent stall detection
          this.supabase
            .from('integration_runs')
            .update({ last_progress_update: new Date().toISOString() })
            .eq('id', this.runId)
            .then(() => {})
            .catch((error) => {
              console.error('Failed to update progress during API fetch:', error);
            });
        },
        activeOnly: activeOnly,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.log('error', 'FETCH_PRODUCTS_ERROR', `Error during product fetching: ${errorMessage}`);
      throw new Error(`Failed to fetch products from Prestashop: ${errorMessage}`);
    }

    this.log('info', 'FETCH_COMPLETE', `Fetched and processed ${totalProductsProcessed} products in ${batchNumber} batches`);

    // Make sure all products are processed by calling the process function one final time
    this.log('info', 'FINAL_PROCESSING', 'Ensuring all products are processed');

    // Check if the temp_integrations_scraped_data table has any records for this run
    const { data: stagedCount, error: countError } = await this.supabase
      .from('temp_integrations_scraped_data')
      .select('id')
      .eq('integration_run_id', this.runId);

    if (countError) {
      const errorMessage = countError && typeof countError === 'object' && 'message' in countError ? (countError as { message: string }).message : 'Unknown error';
      this.log('error', 'DB_COUNT_ERROR', `Error counting staged products: ${errorMessage}`);
    } else {
      const countArray = stagedCount as unknown[];
      this.log('info', 'DB_COUNT', `Staged ${countArray?.length || 0} products for run ${this.runId}`);

      // Set the processed count to the number of staged products
      productsProcessed = countArray?.length || 0;
    }

    // Products are now automatically processed via database triggers
    // No need for manual processing calls
    this.log('info', 'AUTO_PROCESSING', 'Products automatically processed via database triggers');

    // Wait a moment for any remaining processing to complete
    this.log('info', 'DB_PROCESSING_WAIT', 'Waiting for processing to complete...');
    await new Promise(resolve => setTimeout(resolve, 5000)); // Wait 5 seconds

    // Compute created/updated counts from the products table using the run window.
    // The previous implementation queried temp_integrations_scraped_data with a default
    // PostgREST limit of 1000 rows and then assigned all "processed" rows to "created",
    // which produced a fixed nonsensical number (e.g. always 994) for every run.
    try {
      productsCreated = await this.countCreatedSinceRunStart();
      productsUpdated = await this.countUpdatedSinceRunStart();
      this.log('info', 'DB_PROCESSING_COMPLETE',
        `Processed: ${productsProcessed}, Created: ${productsCreated}, Updated: ${productsUpdated}`);
    } catch (error) {
      this.log('error', 'DB_STATS_ERROR', `Exception getting product statistics: ${error instanceof Error ? error.message : 'Unknown error'}`);
      console.error('Full error details:', error);
    }

    return {
      success: true,
      productsProcessed,
      productsUpdated,
      productsCreated,
      logDetails: this.logs,
    };
  }

  /**
   * Execute the sync process for a Google Feed XML integration
   */
  private async syncGoogleFeed(integration: Integration, feed: FeedProgress): Promise<SyncResult> {
    this.log('info', 'FEED_FETCH', 'Fetching Google Feed XML');

    try {
      // Fetch the XML feed
      const response = await fetch(integration.api_url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Safari/537.36'
        }
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch XML feed: ${response.status} ${response.statusText}`);
      }

      const xmlContent = await response.text();
      this.log('info', 'FEED_PARSE', 'Parsing XML feed content');

      // The parser can return items from a truncated response. Never let a
      // partial document reach the final cleanup of absent products.
      const validation = XMLValidator.validate(xmlContent);
      if (validation !== true) {
        throw new Error(`Invalid Google Feed XML (${validation.err.code}, line ${validation.err.line})`);
      }

      // Parse XML with fast-xml-parser
      const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '_',
        parseAttributeValue: true,
        processEntities: false,
        htmlEntities: false,
      });

      const parsedXml = parser.parse(xmlContent);

      // Extract items from the XML structure
      let items: Record<string, unknown>[] = [];

      if (parsedXml.rss?.channel?.item) {
        items = Array.isArray(parsedXml.rss.channel.item)
          ? parsedXml.rss.channel.item
          : [parsedXml.rss.channel.item];
      } else if (parsedXml.feed?.entry) {
        items = Array.isArray(parsedXml.feed.entry)
          ? parsedXml.feed.entry
          : [parsedXml.feed.entry];
      } else if (parsedXml.channel?.item) {
        items = Array.isArray(parsedXml.channel.item)
          ? parsedXml.channel.item
          : [parsedXml.channel.item];
      } else {
        throw new Error('No product items found in XML feed. Expected RSS/channel/item or feed/entry structure.');
      }

      this.log('info', 'FEED_ITEMS', `Found ${items.length} items in XML feed`);

      if (items.length === 0) {
        throw new Error('No product items found in XML feed');
      }

      // Keep input offsets and progress stable even when database calls split.
      const batchSize = 100;
      const totalBatches = Math.ceil(items.length / batchSize);

      for (let i = 0; i < items.length; i += batchSize) {
        const batch = items.slice(i, i + batchSize);
        const batchNumber = Math.floor(i / batchSize) + 1;

        this.log('info', 'BATCH_PROCESSING', `Processing batch ${batchNumber}/${totalBatches} (${batch.length} items)`);

        await this.processGoogleFeedBatch(batch, batchNumber, totalBatches, feed);
        await this.updateRunStatus('processing', { productsProcessed: feed.processed });
      }

      // BEFORE INSERT triggers finish within each transaction. Verify even
      // ambiguous retries against the database before any destructive cleanup.
      const productsProcessed = feed.processed;
      if (!productsProcessed) throw new Error('No products staged');
      const staged = () => this.supabase.from('temp_integrations_scraped_data')
        .select('id', { count: 'exact', head: true }).eq('integration_run_id', this.runId);
      const total = await staged();
      if (total.error || total.count !== productsProcessed) {
        throw new Error(`Staging verification failed: ${total.error?.message ?? `expected ${productsProcessed} rows, found ${total.count}`}`);
      }
      const processed = await staged().eq('status', 'processed');
      // A few rejected identifiers are normal. A large drop risks clearing
      // active products' prices when the cleanup matches only processed rows.
      if (processed.error || !processed.count || processed.count < productsProcessed * 0.95) {
        throw new Error(`Staging verification failed: ${processed.error?.message ?? `${processed.count}/${productsProcessed} rows processed`}`);
      }
      this.log('info', 'STAGING_COMPLETE', `Verified ${productsProcessed} rows staged, ${processed.count} processed`);

      // The exact matched set is known only after successful finalization.
      return {
        success: true,
        productsProcessed,
        productsUpdated: null,
        productsCreated: null,
        logDetails: this.logs,
      };

    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      const errorMessage = integration.api_url ? message.split(integration.api_url).join('[feed URL]') : message;
      this.log('error', 'GOOGLE_FEED_ERROR', `Google Feed sync failed: ${errorMessage}`);
      throw new Error(`Failed to sync Google Feed: ${errorMessage}`);
    }
  }

  /**
   * Process a batch of Google Feed XML items
   */
  private async processGoogleFeedBatch(batch: Record<string, unknown>[], batchNumber: number, totalBatches: number, feed: FeedProgress): Promise<void> {
    const stagedProducts = [];
    const enrichmentConcurrency = 10;

    for (let i = 0; i < batch.length; i += enrichmentConcurrency) {
      const chunk = batch.slice(i, i + enrichmentConcurrency);
      const stagedChunk = await Promise.all(chunk.map(async item => {
        const extractedData = await this.extractProductDataFromXmlItem(item);

        // Skip items without required data
        if (!extractedData.name || extractedData.name.trim() === '') {
          return null;
        }

        return {
          id: randomUUID(),
          integration_run_id: this.runId,
          integration_id: this.integrationId,
          user_id: this.userId,
          name: extractedData.name.trim(),
          sku: extractedData.sku || null,
          ean: extractedData.ean || null,
          brand: extractedData.brand || null,
          our_retail_price: extractedData.our_retail_price,
          our_wholesale_price: extractedData.our_wholesale_price,
          image_url: extractedData.image_url || null,
          our_url: extractedData.our_url || null, // Updated field name to match database schema
          currency_code: extractedData.currency_code || null, // Let database set user's primary currency
          raw_data: item, // Store the entire XML item for reference
          status: 'pending',
          created_at: new Date().toISOString()
        };
      }));

      stagedProducts.push(...stagedChunk);
    }

    const validStagedProducts = stagedProducts.filter(product => product !== null); // Remove null entries

    const uniqueStagedProducts = this.filterDuplicateStagedProducts(
      validStagedProducts,
      `Google Feed batch ${batchNumber}/${totalBatches}`
    );

    if (uniqueStagedProducts.length === 0) {
      this.log('warn', 'BATCH_EMPTY', `Batch ${batchNumber} contained no valid products`);
      return;
    }

    // Only advance after acknowledgement. Reuse the same row IDs across
    // retries and splits so lost responses never reprocess committed rows.
    const started = Date.now();
    // Keep retry boundaries intact. A replay of a possibly committed slice
    // must not include fresh rows from the next slice.
    const pending = [uniqueStagedProducts];
    while (pending.length) {
      const remaining = pending.pop()!;
      const rows = remaining.slice(0, feed.limit);
      if (remaining.length > rows.length) pending.push(remaining.slice(rows.length));
      const callStarted = Date.now();
      const success = await this.stageBatchWithRetry(rows, batchNumber, totalBatches, true);
      const elapsed = Date.now() - callStarted;
      if (success) {
        feed.processed += rows.length;
      } else {
        pending.push(rows);
      }

      // Leave headroom under the observed 8s statement limit. Only shrink on
      // full slow slices, not a short tail. A confirmed rollback splits now.
      if (!success || (elapsed >= 4500 && rows.length === feed.limit && feed.limit > 10)) {
        feed.limit = Math.ceil(rows.length / 2);
        this.log('warn', 'STAGING_RESIZE',
          `Batch ${batchNumber}/${totalBatches}: ${rows.length} rows ${success ? 'took' : 'timed out after'} ${elapsed}ms, limiting subsequent calls to ${feed.limit} rows`);
      }
    }

    const duration = Date.now() - started;
    this.log('info', 'BATCH_STAGED', `Staged batch ${batchNumber}/${totalBatches} (${uniqueStagedProducts.length} products in ${duration}ms)`);
    // Recover from a transient lock on a tiny slice, rather than issuing
    // thousands of one-row writes for the rest of a healthy feed.
    if (feed.limit < 10 && uniqueStagedProducts.length >= 50 && duration < 4500) {
      feed.limit = 10;
    }
  }

  /**
   * Extract product data from XML item based on Google Feed format
   */
  private async extractProductDataFromXmlItem(item: Record<string, unknown>) {
    // Helper function to get value from XML item, handling both direct values and CDATA
    const getValue = (obj: Record<string, unknown> | null, key: string): string | null => {
      if (!obj || typeof obj !== 'object') return null;

      const value = obj[key];
      if (value === undefined || value === null) return null;

      // Handle CDATA sections and direct values
      if (typeof value === 'string') {
        return value.trim();
      }

      // Handle objects with text content
      if (typeof value === 'object' && value && '#text' in value) {
        const textValue = (value as Record<string, unknown>)['#text'];
        return textValue ? textValue.toString().trim() : null;
      }

      return value.toString().trim();
    };

    // Helper function to parse price from string (e.g., "350 SEK" -> 350)
    const parsePrice = (priceStr: string | null): number | null => {
      if (!priceStr) return null;

      // Extract numeric value from price string
      const match = priceStr.match(/[\d,]+\.?\d*/);
      if (match) {
        const numericValue = match[0].replace(/,/g, '');
        const parsed = parseFloat(numericValue);
        return isNaN(parsed) ? null : parsed;
      }

      return null;
    };

    // Extract data according to the mapping specified in the user request
    const title = getValue(item, 'title');
    const link = getValue(item, 'link');
    const imageLink = getValue(item, 'g:image_link');
    const price = getValue(item, 'g:price');
    const salePrice = getValue(item, 'g:sale_price'); // Use sale price if available
    const costOfGoodsSold = getValue(item, 'g:cost_of_goods_sold');
    const gtin = getValue(item, 'g:gtin');
    const brand = getValue(item, 'g:brand');
    const mpn = getValue(item, 'g:mpn');
    const supplierArticleNumber = mpn || await this.fetchLjustemaSupplierArticleNumber(link);

    // Determine which price to use (sale price takes priority)
    const finalPrice = salePrice || price;
    const retailPrice = parsePrice(finalPrice);
    const wholesalePrice = parsePrice(costOfGoodsSold);

    return {
      name: title,
      our_url: link, // Changed from 'url' to 'our_url' to match database schema
      image_url: imageLink,
      our_retail_price: retailPrice,
      our_wholesale_price: wholesalePrice,
      ean: gtin,
      brand: brand,
      sku: supplierArticleNumber,
      currency_code: null // Let database set user's primary currency, could be extracted from price string if needed
    };
  }

  private async fetchLjustemaSupplierArticleNumber(productUrl: string | null): Promise<string | null> {
    if (!productUrl?.includes('ljustema.se')) return null;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    try {
      const response = await fetch(productUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Safari/537.36'
        }
      });

      if (!response.ok) return null;

      const html = await response.text();
      const match = html.match(/<dt[^>]*>\s*Lev\.\s*Art\.nr\s*<\/dt>\s*<dd[^>]*>\s*([^<]+?)\s*<\/dd>/i);
      return match?.[1]?.trim() || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Process a batch of products
   */
  private async processProductBatch(batch: Record<string, unknown>[], batchNumber: number, totalBatches: number | string, integration: Integration): Promise<number> {
    this.log('info', 'BATCH_PROCESSING', `Processing batch ${batchNumber}/${totalBatches} (${batch.length} products)`);

    // Check if we should import raw data based on selective import settings
    const selectiveImportEnabled = integration.configuration?.selectiveImport?.enabled === true;
    const shouldImportRawData = !selectiveImportEnabled || integration.configuration?.selectiveImport?.fields?.raw_data !== false;

    // Prepare the batch for insertion
    const stagedProducts = batch.map(product => {
      // Log the first product in detail to debug
      if (batch.indexOf(product) === 0) {
        console.log('First product raw data:', JSON.stringify(product, null, 2));
        console.log(`Should import raw data: ${shouldImportRawData}`);
      }

      // Make sure we handle empty strings properly
      const sku = product.reference && product.reference !== '' ? product.reference : null;
      const ean = product.ean13 && product.ean13 !== '' ? product.ean13 : null;
      const brand = product.manufacturer_name && product.manufacturer_name !== '' ? product.manufacturer_name : null;
      const imageUrl = product.image_url && product.image_url !== '' ? product.image_url : null;
      const productUrl = product.product_url && product.product_url !== '' ? product.product_url : null;
      const currencyCode = product.currency_code || null; // Let database set user's primary currency

      // Determine what to store in raw_data based on configuration
      let rawDataToStore: Record<string, unknown>;

      if (shouldImportRawData) {
        // Store all extra features and attributes for custom field processing
        rawDataToStore = (product.features as Record<string, unknown>) || {};
      } else {
        // Store minimal data - only basic product information is imported
        rawDataToStore = {};
      }

      return {
        integration_run_id: this.runId,
        integration_id: this.integrationId,
        user_id: this.userId,
        prestashop_product_id: product.id,
        name: product.name,
        sku: sku,
        ean: ean,
        brand: brand,
        our_retail_price: product.price,
        our_wholesale_price: product.wholesale_price || null,
        image_url: imageUrl,
        our_url: productUrl, // Updated field name to match database schema
        currency_code: currencyCode, // Add the currency code
        raw_data: rawDataToStore, // Store custom fields based on configuration
        status: 'pending',
        created_at: new Date().toISOString()
      };
    });

    // Insert the batch into the temp_integrations_scraped_data table with pending status
    console.log(`Inserting ${stagedProducts.length} products into temp_integrations_scraped_data table`);
    console.log('First product in batch:', JSON.stringify(stagedProducts[0], null, 2));

    // Set status to 'pending' for immediate processing
    const uniqueStagedProducts = this.filterDuplicateStagedProducts(
      stagedProducts,
      `Prestashop batch ${batchNumber}/${totalBatches}`
    );

    if (uniqueStagedProducts.length === 0) {
      this.log('warn', 'BATCH_EMPTY', `Batch ${batchNumber}/${totalBatches} contained only duplicate products`);
      return 0;
    }

    const stagedProductsWithStatus = uniqueStagedProducts.map(product => ({
      ...product,
      status: 'pending'
    }));

    // Stage via SECURITY DEFINER RPC with retry/backoff (throws on permanent failure)
    await this.stageBatchWithRetry(stagedProductsWithStatus, batchNumber, totalBatches);

    this.log('info', 'BATCH_STAGED', `Staged batch ${batchNumber}/${totalBatches} (${stagedProductsWithStatus.length} products)`);

    // Products are automatically processed via database triggers after insertion
    this.log('info', 'AUTO_PROCESSING', `Batch ${batchNumber}/${totalBatches} automatically processed via database triggers`);
    return stagedProductsWithStatus.length;
  }

  /**
   * Stage a batch of products with retry/backoff.
   *
   * Return false only for a confirmed rollback that the feed caller can split.
   * Unknown outcomes retry the identical payload with the same identifiers.
   */
  private async stageBatchWithRetry(
    rows: Record<string, unknown>[],
    batchNumber: number,
    totalBatches: number | string,
    googleFeed = false
  ): Promise<boolean> {
    const maxAttempts = 3;
    const baseDelayMs = 1000;

    let lastErrorMessage = 'Unknown error';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const { error } = googleFeed
        ? await insertGoogleFeedRows(this.supabase, this.runId, rows)
        : await this.supabase.rpc('stage_integration_batch', {
          p_run_id: this.runId,
          p_rows: rows,
        });

      if (!error) {
        if (attempt > 1) {
          this.log('info', 'STAGING_RETRY_OK',
            `Batch ${batchNumber}/${totalBatches} succeeded on attempt ${attempt}`);
        }
        return true;
      }

      if (googleFeed && rows.length > 1 && statementTimedOut(error)) return false;

      const errObj = error as unknown as Record<string, unknown>;
      const msg = typeof errObj?.message === 'string' ? errObj.message : 'Unknown error';
      const code = typeof errObj?.code === 'string' ? errObj.code : '';
      lastErrorMessage = msg;

      const retriable =
        /timeout|502|503|504|bad gateway|gateway timeout|ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(msg) ||
        (!googleFeed && code === '57014') /* query_canceled / statement_timeout */ ||
        code === '08006' /* connection_failure */ ||
        code === '08003' /* connection_does_not_exist */;

      if (!retriable || attempt === maxAttempts) {
        this.log('error', 'STAGING_ERROR',
          `Batch ${batchNumber}/${totalBatches} failed on attempt ${attempt}/${maxAttempts}: ${msg}`);
        throw new Error(`Failed to stage products: ${msg}`);
      }

      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      this.log('warn', 'STAGING_RETRY',
        `Batch ${batchNumber}/${totalBatches} transient error on attempt ${attempt}/${maxAttempts}: ${msg}. Retrying in ${delayMs}ms`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }

    // Fallback (should be unreachable): throw with the last error observed
    throw new Error(`Failed to stage products: ${lastErrorMessage}`);
  }

  /**
   * Execute the sync process based on the integration platform
   */
  async executeSync(): Promise<SyncResult> {
    let preserveStagedRows = false;
    try {
      this.seenProductKeys.clear();
      this.feed = null;

      // Start heartbeat to prevent stall detection
      this.startHeartbeat();

      // Anchor the run start in Postgres server time (not worker clock). The BEFORE INSERT
      // trigger on temp_integrations_scraped_data uses NOW() to set products.updated_at;
      // even sub-second drift between the worker clock and the database clock would cause
      // the created/updated count queries below to miss every affected row.
      try {
        const { data: nowData, error: nowError } = await this.supabase.rpc('db_now');
        if (nowError || !nowData) {
          this.runStartedAt = new Date().toISOString();
        } else {
          this.runStartedAt = nowData as unknown as string;
        }
      } catch {
        this.runStartedAt = new Date().toISOString();
      }

      // Update run status to processing
      await this.updateRunStatus('processing');
      this.log('info', 'SYNC_START', 'Starting integration sync using staged approach');

      // Fetch the integration details
      const { data: integration, error: integrationError } = await this.supabase
        .from('integrations')
        .select('*')
        .eq('id', this.integrationId)
        .eq('user_id', this.userId)
        .single();

      if (integrationError || !integration) {
        const errorMessage = integrationError && typeof integrationError === 'object' && 'message' in integrationError ? (integrationError as { message: string }).message : 'Integration not found';
        throw new Error(`Failed to fetch integration: ${errorMessage}`);
      }

      // Type assertion for the integration data
      const typedIntegration = integration as Integration;

      // Execute the appropriate sync method based on the platform
      let result: SyncResult;

      switch (typedIntegration.platform.toLowerCase()) {
        case 'prestashop':
          result = await this.syncPrestashop(typedIntegration);
          break;

        case 'google-feed':
          this.feed = { processed: 0, limit: 100, lastLogWrite: 0 };
          result = await this.syncGoogleFeed(typedIntegration, this.feed);
          preserveStagedRows = true;
          break;

        default:
          throw new Error(`Unsupported platform: ${typedIntegration.platform}`);
      }

      // Simple approach: Enable the auto-processing trigger to handle records automatically
      this.log('info', 'PROCESSING_START', 'Records will be processed automatically by database trigger');

      // Run cleanup to remove our_* fields from products no longer in integration
      this.log('info', 'CLEANUP_START', 'Running cleanup for removed products');
      try {
        const cleanup = () => this.feed
          ? this.supabase.rpc('finalize_google_feed', {
            p_integration_run_id: this.runId, p_expected_rows: this.feed.processed,
          })
          : this.supabase.rpc('cleanup_removed_integration_products', { p_integration_run_id: this.runId });
        let response = await cleanup();
        // A committed cleanup deletes its inputs. Repeating it on a lost
        // response could clear the entire catalog. Retry only a known rollback.
        if (this.feed && response.error && statementTimedOut(response.error)) {
          this.log('warn', 'CLEANUP_RETRY', 'Cleanup statement timed out and rolled back. Retrying once');
          await new Promise(resolve => setTimeout(resolve, 2000));
          response = await cleanup();
        }
        const { data: cleanupResult, error: cleanupError } = response;

        if (cleanupError) {
          if (this.feed) throw new Error(cleanupError.message);
          this.log('error', 'CLEANUP_ERROR', `Cleanup failed: ${cleanupError.message}`);
          // Don't fail the entire sync if cleanup fails
        } else if (cleanupResult && Array.isArray(cleanupResult) && cleanupResult.length > 0) {
          const cleaned = (cleanupResult[0] as { cleaned_count?: number }).cleaned_count || 0;
          const deleted = (cleanupResult[0] as { deleted_temp_records?: number }).deleted_temp_records || 0;
          if (this.feed && deleted !== this.feed.processed) {
            throw new Error(`Expected cleanup of ${this.feed.processed} rows, got ${deleted}`);
          }
          this.log('info', 'CLEANUP_COMPLETE',
            `Cleanup complete: ${cleaned} products cleared, ${deleted} temp records deleted`);
          if (this.feed) {
            await this.recordGoogleFeedStats(result, cleanupResult[0].updated_timestamps);
          }
        } else if (this.feed) {
          throw new Error('Missing cleanup acknowledgement');
        }
      } catch (error) {
        if (this.feed) {
          const message = `Google Feed cleanup failed: ${error instanceof Error ? error.message : 'Unknown error'}`;
          this.log('error', 'CLEANUP_ERROR', message);
          throw new Error(message);
        }
        this.log('error', 'CLEANUP_EXCEPTION',
          `Cleanup exception: ${error instanceof Error ? error.message : 'Unknown error'}`);
        // Don't fail the entire sync if cleanup fails
      }

      // Update run status to completed
      await this.updateRunStatus('completed', {
        productsProcessed: result.productsProcessed,
        productsUpdated: result.productsUpdated,
        productsCreated: result.productsCreated,
      });

      // Update integration status
      await updateIntegrationStatus(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.supabase as any,
        this.integrationId,
        'active',
        'success'
      );

      this.log('info', 'SYNC_COMPLETE', `Sync completed. Processed: ${result.productsProcessed}, Updated: ${result.productsUpdated}, Created: ${result.productsCreated}`);

      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error during sync';
      this.log('error', 'SYNC_ERROR', `Sync failed: ${errorMessage}`);

      if (preserveStagedRows) {
        this.log('warn', 'STAGING_RETAINED', 'Leaving any remaining staged rows for diagnosis');
      } else {
        // Remove a partial run without touching published product data.
        try {
          const { error: cleanupError } = await this.supabase
            .from('temp_integrations_scraped_data')
            .delete()
            .eq('integration_run_id', this.runId);
          if (cleanupError) {
            this.log('warn', 'CLEANUP_AFTER_ERROR_FAILED',
              `Could not delete staged rows after failure: ${cleanupError.message}`);
          } else {
            this.log('info', 'CLEANUP_AFTER_ERROR', 'Deleted staged rows for failed run');
          }
        } catch (cleanupException) {
          this.log('warn', 'CLEANUP_AFTER_ERROR_EXCEPTION',
            `Cleanup exception: ${cleanupException instanceof Error ? cleanupException.message : 'Unknown error'}`);
        }
      }

      // Update run status to failed
      await this.updateRunStatus('failed', { productsProcessed: this.feed?.processed }, errorMessage);

      // Update integration status - keep it active so it can be rescheduled
      await updateIntegrationStatus(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.supabase as any,
        this.integrationId,
        'active',
        'failed'
      );

      return {
        success: false,
        productsProcessed: this.feed?.processed ?? 0,
        productsUpdated: 0,
        productsCreated: 0,
        errorMessage,
        logDetails: this.logs,
      };
    } finally {
      // Always stop the heartbeat when sync is complete or failed
      this.stopHeartbeat();
    }
  }
}
