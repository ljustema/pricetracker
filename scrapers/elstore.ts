/**
 * PriceTracker - Elstore.se Product Scraper (Crawlee + API Hybrid)
 *
 * This scraper uses a hybrid approach:
 * 1. Crawlee for fast parallel URL discovery and product_id/variant_id extraction
 * 2. Elstore's API for exact product data and stock information
 *
 * API requests share a rate limit and a bounded recovery budget.
 */

import { CheerioCrawler, RequestQueue, Configuration } from 'crawlee';
import { XMLParser } from 'fast-xml-parser';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import fetch from 'node-fetch';
// import * as os from 'os'; // Not needed anymore

// ------------------------------------ //
// ------- CONFIGURATION SECTION ------ //
// ------------------------------------ //

const CONFIG = {
  SITE: {
    NAME: "Elstore.se",
    BASE_URL: "https://elstore.se",
    API_BASE: "https://elstore.se/frontend-api",
  },

  PERFORMANCE: {
    MAX_CONCURRENCY: 3,
    BATCH_SIZE: 50,
    REQUEST_TIMEOUT: 30,
    MAX_RETRIES: 3,
    MAX_REQUESTS_PER_MINUTE: 350,
    API_BATCH_CONCURRENCY: 2,
    API_MIN_INTERVAL_MS: 250,
    API_RECOVERY_INTERVAL_MS: 1500,
    API_RETRY_DELAY_MS: 20000,
    API_MAX_RETRY_DELAY_MS: 180000,
    API_MAX_FAILURES: 18,
    API_MAX_DEFERRED: 6,
  },

  SITEMAP: {
    INDEX_URL: "https://elstore.se/sitemap.xml",
    PRODUCT_FILTER: "/sv/products/",
  }
};

// ------------------------------------ //
// --------- TYPE DEFINITIONS ---------- //
// ------------------------------------ //

interface ScriptMetadata {
  name: string;
  version: string;
  description: string;
  target_url: string;
  required_libraries: string[];
  batch_size: number;
  max_concurrency: number;
  collection_strategy: 'api' | 'scraping';
}

interface ScriptContext {
  activeBrandNames?: string[];
  filterByActiveBrands?: boolean;
  ownProductEans?: string[];
  ownProductSkuBrands?: { sku: string; brand: string }[];
  scrapeOnlyOwnProducts?: boolean;
  isTestRun?: boolean;
  isValidation?: boolean;
  run_id?: string;
  limit_products?: number;
}

interface ProductVariant {
  product_id: string;
  variant_id: string;
  url: string;
  fallback_brand?: string | null;
  fallback_ean?: string | null;
  fallback_sku?: string | null;
}

interface StockData {
  quantity: number | null;
  status: string | null;
  availability_date: Date | null;
  total_stock: number | null;
  combinations_stock: Array<{
    article_number: string;
    stock: number;
    price: number;
    campaign_price?: number;
    stock_type: number;
    empty_stock_text?: string;
  }> | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  raw_data: Record<string, any> | null;
}

interface ScrapedProductData {
  name: string;
  competitor_price: number | null;
  currency_code: string | null;
  competitor_url: string;
  sku: string | null;
  brand: string | null;
  ean: string | null;
  image_url: string | null;
  is_available: boolean;
  description?: string | null;
  raw_price?: string | null;
  stock_quantity?: number | null;
  stock_status?: string | null;
  availability_date?: Date | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  raw_stock_data?: Record<string, any> | null;
  stock_data?: StockData | null;
  raw_data?: Record<string, string | number | boolean | null> | null;
}

// ------------------------------------ //
// -------- UTILITY FUNCTIONS --------- //
// ------------------------------------ //

function logProgress(message: string, phase?: number): void {
  if (phase !== undefined) {
    console.error(`PROGRESS: Phase ${phase}: ${message}`);
  } else {
    console.error(`PROGRESS: ${message}`);
  }
}

function logError(message: string, error?: unknown): void {
  console.error(`ERROR: ${message}`);
  if (error instanceof Error && error.stack) {
    console.error(error.stack);
  } else if (error) {
    console.error(String(error));
  }
}

// ------------------------------------ //
// ------ METADATA FUNCTION ----------- //
// ------------------------------------ //

function getMetadata(): ScriptMetadata {
  return {
    name: `${CONFIG.SITE.NAME} Product Scraper (Crawlee + API)`,
    version: "2.1.0",
    description: `High-performance hybrid scraper for ${CONFIG.SITE.NAME} using Crawlee + API`,
    target_url: CONFIG.SITE.BASE_URL,
    required_libraries: ["crawlee", "fast-xml-parser", "node-fetch", "yargs"],
    batch_size: CONFIG.PERFORMANCE.BATCH_SIZE,
    max_concurrency: CONFIG.PERFORMANCE.MAX_CONCURRENCY,
    collection_strategy: 'api'
  };
}

// ------------------------------------ //
// ----- CONFIGURATION FUNCTION ------- //
// ------------------------------------ //

function configureCrawleeStorage(): Configuration {
  try {
    const memoryConfig = new Configuration({
      persistStorage: false,
    });

    Configuration.getGlobalConfig().set('persistStorage', false);
    logProgress(`Configured Crawlee for memory-only storage.`);
    return memoryConfig;
  } catch (error) {
    logError("Failed to configure Crawlee storage settings", error);
    throw error;
  }
}

// ------------------------------------ //
// ----- SITEMAP DISCOVERY ------------ //
// ------------------------------------ //

async function fetchSitemapUrls(): Promise<string[]> {
  try {
    logProgress('Fetching product URLs from sitemap', 1);

    // Get main sitemap index
    const response = await fetch(CONFIG.SITEMAP.INDEX_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });

    if (!response.ok || response.status === 202) {
      throw new Error(`Failed to fetch sitemap: ${response.status}`);
    }

    const xmlContent = await response.text();
    const parser = new XMLParser();
    const result = parser.parse(xmlContent);

    // Find all product sitemap URLs
    const productSitemaps: string[] = [];
    const sitemaps = result.sitemapindex?.sitemap || [];
    
    for (const sitemap of Array.isArray(sitemaps) ? sitemaps : [sitemaps]) {
      if (sitemap.loc && sitemap.loc.includes('/products/')) {
        productSitemaps.push(sitemap.loc);
      }
    }

    logProgress(`Found ${productSitemaps.length} product sitemaps`, 1);

    // Fetch URLs from all product sitemaps
    const allUrls: string[] = [];
    
    for (let i = 0; i < productSitemaps.length; i++) {
      const sitemapUrl = productSitemaps[i];
      logProgress(`Processing sitemap ${i + 1}/${productSitemaps.length}`, 1);
      
      const sitemapResponse = await fetch(sitemapUrl);
      if (!sitemapResponse.ok || sitemapResponse.status === 202) {
        throw new Error(`Incomplete sitemap (HTTP ${sitemapResponse.status}) at ${sitemapUrl}`);
      }
      const sitemapResult = parser.parse(await sitemapResponse.text());
      if (!sitemapResult.urlset) throw new Error(`Invalid product sitemap at ${sitemapUrl}`);
      const urls = sitemapResult.urlset.url || [];
      for (const urlEntry of Array.isArray(urls) ? urls : [urls]) {
        if (urlEntry.loc && urlEntry.loc.includes(CONFIG.SITEMAP.PRODUCT_FILTER)) {
          allUrls.push(urlEntry.loc);
        }
      }
    }

    logProgress(`Total product URLs discovered: ${allUrls.length}`, 1);
    return allUrls;

  } catch (error) {
    throw new Error(`Elstore sitemap discovery failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ------------------------------------ //
// ---- PRODUCT ID EXTRACTION --------- //
// ------------------------------------ //

async function extractProductVariants(productUrls: string[], _context: ScriptContext): Promise<ProductVariant[]> {
  logProgress(`Extracting product/variant IDs from ${productUrls.length} URLs`, 1);

  const variants: ProductVariant[] = [];
  let failedRequestCount = 0;
  let accessFailure = '';
  const requestQueue = await RequestQueue.open();

  // Add URLs to queue
  for (const url of productUrls) {
    await requestQueue.addRequest({
      url,
      userData: { label: 'EXTRACT_IDS' }
    });
  }

  const optimalConcurrency = CONFIG.PERFORMANCE.MAX_CONCURRENCY;

  logProgress(`Using ${optimalConcurrency} concurrent requests for ID extraction`, 1);

  const crawler = new CheerioCrawler({
    requestQueue,
    maxConcurrency: optimalConcurrency,
    requestHandlerTimeoutSecs: CONFIG.PERFORMANCE.REQUEST_TIMEOUT,
    maxRequestRetries: CONFIG.PERFORMANCE.MAX_RETRIES,
    maxRequestsPerMinute: CONFIG.PERFORMANCE.MAX_REQUESTS_PER_MINUTE,

    // A block must stop discovery, never trigger session rotation or retries.
    useSessionPool: false,
    retryOnBlocked: false,
    postNavigationHooks: [async ({ request, response, crawler }) => {
      if (!response) return;
      const status = response.statusCode ?? 0;
      if ([401, 403, 429].includes(status) || response.headers['cf-mitigated'] === 'challenge' ||
          response.headers['x-amzn-waf-action']) {
        accessFailure ||= `Elstore discovery blocked (HTTP ${status}) at ${request.url}`;
        request.noRetry = true;
        crawler.stop(accessFailure);
        throw new Error(accessFailure);
      }
    }],
    minConcurrency: 1,

    // Custom headers for each request
    preNavigationHooks: [
      async ({ request }) => {
        // Add realistic headers
        request.headers = {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8',
          'Accept-Language': 'sv-SE,sv;q=0.9,en;q=0.8',
          'Accept-Encoding': 'gzip, deflate, br',
          'DNT': '1',
          'Connection': 'keep-alive',
          'Upgrade-Insecure-Requests': '1',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Cache-Control': 'max-age=0',
        };
      }
    ],

    requestHandler: async ({ request, $, crawler, response }) => {
      if (response && isChallenge($('title').text())) {
        accessFailure ||= `Elstore discovery challenge at ${request.url}`;
        request.noRetry = true;
        crawler.stop(accessFailure);
        throw new Error(accessFailure);
      }
      if (response?.statusCode === 202) throw new Error(`Incomplete HTTP 202 page at ${request.url}`);
      try {
        // Extract product_id and variant_id from HTML attributes
        const productIdMatch = $('[product-id]').attr('product-id');
        const variantIdMatch = $('[variant-id]').attr('variant-id');

        if (productIdMatch && variantIdMatch) {
          let fallbackBrand: string | null = null;
          let fallbackEan: string | null = null;
          let fallbackSku: string | null = null;

          $('script[type="application/ld+json"]').each((_, element) => {
            if (fallbackBrand && fallbackEan) return;

            try {
              const rawJson = $(element).contents().text().trim();
              if (!rawJson) return;

              const parsedJson = JSON.parse(rawJson);
              const entries = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
              const productJson = entries.find((entry: any) => entry?.['@type'] === 'Product');
              if (!productJson) return;

              const brandValue = productJson.brand;
              if (!fallbackBrand) {
                fallbackBrand = typeof brandValue === 'string' ? brandValue : brandValue?.name || null;
              }
              if (!fallbackEan) {
                // Structured data describes one SKU, not every variant on the page.
                fallbackEan = productJson.gtin || productJson.gtin13 || null;
                fallbackSku = productJson.sku ? String(productJson.sku).trim() : null;
              }
            } catch (_jsonError) {
              // Ignore malformed structured data and continue with API data.
            }
          });

          variants.push({
            product_id: productIdMatch,
            variant_id: variantIdMatch,
            url: request.url,
            fallback_brand: fallbackBrand,
            fallback_ean: fallbackEan,
            fallback_sku: fallbackSku
          });

          if (variants.length % 100 === 0) {
            logProgress(`Extracted ${variants.length} product variants so far`, 1);
          }
        }
      } catch (error) {
        logError(`Error extracting IDs from ${request.url}`, error);
      }
    },

    failedRequestHandler: async ({ request, error }) => {
      failedRequestCount++;
      logError(accessFailure || `Failed to extract IDs from ${request.url}`, error);
    }
  });

  await crawler.run();

  if (accessFailure) throw new Error(accessFailure);
  if (failedRequestCount > 0) {
    throw new Error(`Failed to extract IDs from ${failedRequestCount} product pages. Aborting run to prevent incomplete data.`);
  }

  logProgress(`Extracted ${variants.length} unique product variants`, 1);
  return variants;
}

// ------------------------------------ //
// -------- API FUNCTIONS ------------- //
// ------------------------------------ //

interface ApiSession {
  cookies: Map<string, string>;
  csrfToken: string;
  xsrfToken: string;
  fetch: (url: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; statusText: string; json: () => Promise<unknown>; text: () => Promise<string>; headers: { raw: () => Record<string, string[]>; get: (name: string) => string | null } }>;
}

function isChallenge(text: string): boolean {
  return /just a moment|verify (?:that )?you are human|attention required|access denied|cf-chl-|challenge-platform|awswafcaptcha|checking your browser/i.test(text);
}

type ApiFailure = {
  ok: false;
  variant: ProductVariant;
  message: string;
  fatal: boolean;
  rateLimited: boolean;
  retryAfterMs: number;
};
type ApiAttempt = { ok: true; products: ScrapedProductData[] } | ApiFailure;

// Return a classified result so an isolated failure cannot discard successful
// siblings. Never log response bodies, session tokens or cookies.
async function fetchApiProductOnce(variant: ProductVariant, session: ApiSession,
  headers: Record<string, string>, attempt: number): Promise<ApiAttempt> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CONFIG.PERFORMANCE.REQUEST_TIMEOUT * 1000);
  let status = 0;
  let retryAfterMs = 0;
  let diagnostic = 'no HTTP response';
  const failure = (reason: string, fatal = false): ApiFailure => ({
    ok: false, variant, fatal, rateLimited: status === 429, retryAfterMs,
    message: `Elstore product ${variant.product_id} (variant ${variant.variant_id}) ${variant.url}, attempt ${attempt}: ${reason}, ${diagnostic}`
  });
  try {
    const response = await session.fetch(`${CONFIG.SITE.API_BASE}/product/state`, {
      method: 'POST', headers, signal: controller.signal, redirect: 'manual',
      body: JSON.stringify({ product_id: variant.product_id, variant_id: variant.variant_id })
    });
    status = response.status;
    diagnostic = `HTTP ${status}`;
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter) {
      const ms = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      if (!Number.isNaN(ms)) retryAfterMs = Math.max(0, ms);
    }
    if (response.headers.get('cf-mitigated') === 'challenge' || response.headers.get('x-amzn-waf-action')) {
      return failure('access challenge', true);
    }
    if (status !== 429 && !response.ok && status < 500) return failure('request refused', true);

    const body = await response.text();
    diagnostic += `, body length ${body.length}`;
    if (isChallenge(body.slice(0, 4096)) && !body.trimStart().startsWith('{')) {
      return failure('access challenge', true);
    }
    if (status === 429 || status >= 500) return failure('server unavailable');
    if (status !== 200 || !body.trim()) return failure('incomplete response');
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return failure('invalid JSON', /^\s*</.test(body));
    }
    if (!data?.product || typeof data.product !== 'object') return failure('missing product');
    if ((data.product.id != null && String(data.product.id) !== variant.product_id) ||
        (data.selected_variant?.id != null && String(data.selected_variant.id) !== variant.variant_id)) {
      return failure('response identifiers differ from request', true);
    }
    let products: ScrapedProductData[];
    try {
      products = await processApiProductData(data, variant);
    } catch {
      return failure('invalid product variant data');
    }
    if (!products.length || products.some(p => !p.name || !Number.isFinite(p.competitor_price) || (p.competitor_price ?? 0) <= 0)) {
      return failure('missing product data or invalid price');
    }
    return { ok: true, products };
  } catch {
    return failure(controller.signal.aborted ? 'request timed out' : 'request or response read failed');
  } finally {
    clearTimeout(timeout);
  }
}

async function establishApiSession(): Promise<ApiSession> {
  try {
    // Import fetch dynamically to avoid TypeScript issues
    const { default: fetch } = await import('node-fetch');

    const session = {
      cookies: new Map<string, string>(),
      csrfToken: '',
      xsrfToken: '',
      fetch: fetch
    };

    // Get main page to establish session and extract tokens
    const response = await fetch(`${CONFIG.SITE.BASE_URL}/sv`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8',
        'Accept-Language': 'sv-SE,sv;q=0.9,en;q=0.8',
        'Accept-Encoding': 'gzip, deflate, br',
        'DNT': '1',
        'Connection': 'keep-alive',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Cache-Control': 'max-age=0',
      }
    });

    if (!response.ok || response.status === 202 || response.headers.get('cf-mitigated') === 'challenge' ||
        response.headers.get('x-amzn-waf-action')) {
      throw new Error(`Failed to fetch main page: ${response.status}`);
    }

    // Extract cookies from response
    const setCookieHeaders = response.headers.raw()['set-cookie'] || [];
    for (const cookie of setCookieHeaders) {
      const [nameValue] = cookie.split(';');
      const [name, value] = nameValue.split('=');
      if (name && value) {
        session.cookies.set(name.trim(), value.trim());
      }
    }

    // Extract CSRF token from HTML
    const html = await response.text();
    if (isChallenge(html)) throw new Error('Elstore session returned an access challenge');
    const csrfMatch = html.match(/name="csrf-token" content="([^"]+)"/);
    if (csrfMatch) {
      session.csrfToken = csrfMatch[1];
    }

    // Get XSRF token from cookies
    session.xsrfToken = session.cookies.get('XSRF-TOKEN') || '';

    logProgress(`API session established - CSRF: ${session.csrfToken ? 'found' : 'missing'}, XSRF: ${session.xsrfToken ? 'found' : 'missing'}, Cookies: ${session.cookies.size}`);
    return session;
  } catch (error) {
    throw new Error(`Elstore API session failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function apiHeaders(session: ApiSession): Record<string, string> {
  // Build cookie string
  const cookieString = Array.from(session.cookies.entries())
    .map((entry) => `${entry[0]}=${entry[1]}`)
    .join('; ');

  // Prepare headers with all required tokens
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'sv-SE,sv;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    'Content-Type': 'application/json',
    'Origin': CONFIG.SITE.BASE_URL,
    'Referer': `${CONFIG.SITE.BASE_URL}/sv`,
    'X-Requested-With': 'XMLHttpRequest',
    'DNT': '1',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'sec-ch-ua': '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
  };

  // Add cookies and tokens
  if (cookieString) {
    headers['Cookie'] = cookieString;
  }
  if (session.csrfToken) {
    headers['X-CSRF-TOKEN'] = session.csrfToken;
  }
  if (session.xsrfToken) {
    headers['X-XSRF-TOKEN'] = session.xsrfToken;
  }

  return headers;
}

async function collectApiProducts(variants: ProductVariant[], session: ApiSession, context: ScriptContext): Promise<void> {
  const config = CONFIG.PERFORMANCE;
  const headers = apiHeaders(session);
  const deferred: ApiFailure[] = [];
  let nextStart = 0;
  let failures = 0;
  let verified = 0;
  let outputCount = 0;
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const emit = (result: ApiAttempt) => {
    if (!result.ok) return;
    verified++;
    for (const product of result.products) {
      if (productPassesFilters(product, context)) {
        console.log(JSON.stringify(product));
        outputCount++;
      }
    }
  };

  // Each pause is global. No other requests are running by the time we wait.
  // Never cap Retry-After by retrying early. Stop if it exceeds the idle budget.
  async function pause(issues: ApiFailure[], backoff: number): Promise<void> {
    const fatal = issues.find(issue => issue.fatal);
    if (fatal) throw new Error(fatal.message);
    const message = issues.reduce((a, b) => a.retryAfterMs >= b.retryAfterMs ? a : b).message;
    if (failures >= config.API_MAX_FAILURES) throw new Error(`${message}. Stopped after ${failures} API failures`);
    const delay = Math.max(backoff, ...issues.map(issue => issue.retryAfterMs));
    if (delay > config.API_MAX_RETRY_DELAY_MS) throw new Error(`${message}. Retry-After too long (${delay}ms)`);
    console.error(`WARNING: ${message}. Pausing all API requests for ${delay}ms (${issues.length} pending)`);
    await sleep(delay);
  }

  async function recover(issues: ApiFailure[], attempt: number): Promise<ApiFailure[]> {
    const missing: ApiFailure[] = [];
    if (attempt === 2) failures += issues.length;
    await pause(issues, config.API_RETRY_DELAY_MS * (attempt - 1));
    for (const item of issues) {
      if (Date.now() < nextStart) await sleep(nextStart - Date.now());
      nextStart = Date.now() + config.API_RECOVERY_INTERVAL_MS;
      const result = await fetchApiProductOnce(item.variant, session, headers, attempt);
      if (result.ok) {
        emit(result);
      } else {
        failures++;
        if (result.fatal || result.rateLimited) throw new Error(result.message);
        // Even a single failed retry blocks the queue until the next permitted start.
        if (attempt !== 3 || item !== issues[issues.length - 1]) await pause([result], config.API_RETRY_DELAY_MS);
        missing.push(result);
      }
    }
    return missing;
  }

  let index = 0;
  let consecutiveMissing = 0;
  let nextProgress = config.BATCH_SIZE;
  while (index < variants.length) {
    const pending: Promise<ApiAttempt>[] = [];
    let pauseRequested = false;
    while (pending.length < config.API_BATCH_CONCURRENCY && index < variants.length) {
      if (Date.now() < nextStart) await sleep(nextStart - Date.now());
      if (pauseRequested) break;
      nextStart = Date.now() + config.API_MIN_INTERVAL_MS;
      pending.push(fetchApiProductOnce(variants[index++], session, headers, 1).then(result => {
        if (!result.ok) pauseRequested = true;
        return result;
      }));
    }
    const results = await Promise.all(pending);
    results.forEach(emit);
    const issues = results.filter((result): result is ApiFailure => !result.ok);
    const missing = issues.length ? await recover(issues, 2) : [];
    consecutiveMissing = missing.length === results.length ? consecutiveMissing + missing.length : 0;
    deferred.push(...missing);
    if (consecutiveMissing >= 3 || deferred.length >= config.API_MAX_DEFERRED) {
      throw new Error(`${missing[0].message}. Stopped with ${deferred.length} unresolved products`);
    }
    if (index >= nextProgress || index === variants.length) {
      logProgress(`Processed ${index}/${variants.length} products, output ${outputCount} valid products, deferred ${deferred.length}`, 2);
      nextProgress += config.BATCH_SIZE;
    }
  }
  // One final pass for isolated gaps only. Successful products are never retried.
  if (deferred.length) {
    const unresolved = await recover(deferred, 3);
    if (unresolved.length) throw new Error(`${unresolved[0].message}. Incomplete run: ${unresolved.length} unresolved products`);
  }
  logProgress(`Scraping completed. Processed ${verified} products, output ${outputCount} valid products.`, 2);
}

// Helper function to process single API response and extract all variants
async function processApiProductData(apiData: unknown, variant: ProductVariant): Promise<ScrapedProductData[]> {
  try {
    // Type guard for API data - use any for simplicity since we know the structure
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = apiData as any;

    const products: ScrapedProductData[] = [];
    const mainProduct = data.product || {};
    const selectedVariant = data.selected_variant || {};

    // Get all variants from the API response
    const allVariants = mainProduct.variants || [selectedVariant];

    // Refuse identifiers reused by different SKUs, even when the API supplies them.
    const eanSkus = new Map<string, Set<string>>();
    for (const item of allVariants) {
      if (!item?.sku) continue;
      const candidate = item.primary_gtin || item.gtin || (
        variant.fallback_sku === String(item.sku).trim() ? variant.fallback_ean : null
      );
      if (candidate) {
        const key = String(candidate).trim();
        const skus = eanSkus.get(key) || new Set<string>();
        skus.add(String(item.sku).trim());
        eanSkus.set(key, skus);
      }
    }

    for (const variantData of allVariants) {
      if (!variantData || !variantData.sku) continue;

      const name = mainProduct.name || '';
      const brandData = mainProduct.denormalized_brand || {};
      const brand = brandData.name?.sv || mainProduct.brand?.name?.sv || mainProduct.brand?.name || variant.fallback_brand || '';

      const sku = variantData.sku || '';
      // Never copy the selected page variant's EAN to sibling sizes/colors.
      // Without a variant EAN, matching must use that variant's SKU + brand.
      const candidateEan = variantData.primary_gtin || variantData.gtin || (
        variant.fallback_sku && String(sku).trim() === variant.fallback_sku
          ? variant.fallback_ean || null
          : null
      );

      const normalizedEan = candidateEan ? String(candidateEan).trim() : null;
      const ean = normalizedEan && eanSkus.get(normalizedEan)?.size === 1 ? normalizedEan : null;

      const priceData = variantData.price || {};
      const formattedPrice = priceData.formatted_price || '0 kr';

      // Handle Swedish price format: "7 495,50 kr" -> 7495.50
      const priceStr = formattedPrice
        .replace(/\s+/g, '')           // Includes non-breaking spaces before the currency
        .replace(/kr$/i, '')
        .replace(',', '.');

      const competitorPrice = /^\d+(?:\.\d+)?$/.test(priceStr) ? Number(priceStr) : 0;

      // Better stock handling - check available_stock, display_stock, and stock fields
      const availableStock = variantData.available_stock ?? 0;
      const displayStock = variantData.display_stock ?? 0;
      const stockField = parseFloat(variantData.stock || '0');

      // Use the most accurate stock value
      const stockQuantity = availableStock || displayStock || stockField || 0;

      // Determine stock status based on actual stock levels and always_orderable flag
      let stockStatus = "out_of_stock";
      let isAvailable = false;

      if (stockQuantity > 0) {
        stockStatus = "in_stock";
        isAvailable = true;
      } else if (stockQuantity < 0) {
        stockStatus = "back_order"; // Negative stock = backorder (use underscore format)
        isAvailable = false;
      } else {
        // Stock is 0 - check if product is always orderable
        const alwaysOrderable = variantData.always_orderable;

        if (alwaysOrderable) {
          // If always orderable despite 0 stock, it's back_order
          stockStatus = "back_order";
          isAvailable = true;
        } else {
          stockStatus = "out_of_stock";
          isAvailable = false;
        }
      }

      // Get the correct image for this variant
      const images = mainProduct.images || [];
      let imageUrl = null;

      // Try to find the image that matches this variant's image_id
      if (variantData.image_id) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const variantImage = images.find((img: any) => img.id === variantData.image_id);
        if (variantImage) {
          imageUrl = variantImage.thumb_url;
        }
      }

      // Fallback to first image if no variant-specific image found
      if (!imageUrl && images.length > 0) {
        imageUrl = images[0]?.thumb_url || null;
      }

      const productData: ScrapedProductData = {
        name: variantData.name || name, // Use variant name if available
        competitor_price: competitorPrice,
        currency_code: "SEK",
        competitor_url: variant.url,
        image_url: imageUrl,
        sku: sku,
        brand: brand || null,
        ean: ean,
        is_available: isAvailable,
        description: null,
        raw_price: formattedPrice,

        // Individual stock fields for temp_competitors_scraped_data
        stock_quantity: stockQuantity > 0 ? stockQuantity : null,
        stock_status: stockStatus,
        availability_date: null,

        // Raw stock data for debugging (not custom fields)
        raw_stock_data: {
          available_stock: availableStock,
          display_stock: displayStock,
          stock_field: stockField
        },

        // Structured stock data for worker expectations
        stock_data: {
          quantity: stockQuantity > 0 ? stockQuantity : null,
          status: stockStatus,
          availability_date: null,
          total_stock: stockQuantity,
          combinations_stock: null,
          raw_data: null // Don't use raw_data here to avoid custom fields
        },

        // Don't use raw_data to avoid creating custom fields
        raw_data: null
      };

      products.push(productData);
    }

    return products;

  } catch {
    throw new Error(`Invalid API data for product ${variant.product_id}`);
  }
}

// ------------------------------------ //
// -------- FILTERING FUNCTIONS ------- //
// ------------------------------------ //

function productPassesFilters(product: ScrapedProductData, context: ScriptContext): boolean {
  // Filter by active brands
  if (context.filterByActiveBrands && product.brand) {
    if (!context.activeBrandNames?.includes(product.brand)) {
      return false;
    }
  }

  // Filter by own products
  if (context.scrapeOnlyOwnProducts) {
    let isOwnProduct = false;

    // Check EAN match
    if (product.ean && context.ownProductEans?.includes(product.ean)) {
      isOwnProduct = true;
    }

    // Check SKU/Brand match
    if (!isOwnProduct && product.sku && product.brand) {
      for (const ownProduct of context.ownProductSkuBrands || []) {
        if (ownProduct.sku === product.sku && ownProduct.brand === product.brand) {
          isOwnProduct = true;
          break;
        }
      }
    }

    if (!isOwnProduct) {
      return false;
    }
  }

  return true;
}

// ------------------------------------ //
// --------- MAIN SCRAPE FUNCTION ----- //
// ------------------------------------ //

async function scrape(context: ScriptContext): Promise<void> {
  try {
    logProgress('Starting Elstore collection');
    configureCrawleeStorage();

    const isTestRun = context.isTestRun;
    const limitProducts = context.limit_products;

    // PHASE 1: URL Collection and ID Extraction
    logProgress("Starting Phase 1: URL Collection and ID Extraction...", 1);

    // Get product URLs from sitemap
    let productUrls = await fetchSitemapUrls();

    if (productUrls.length === 0) {
      throw new Error("No product URLs found in sitemap");
    }

    // Limit URLs for testing
    if (isTestRun || limitProducts) {
      const limit = limitProducts || 20;
      productUrls = productUrls.slice(0, limit);
      logProgress(`Test mode: limiting to ${productUrls.length} URLs`, 1);
    }

    // Extract product/variant IDs using Crawlee
    const productVariants = await extractProductVariants(productUrls, context);

    if (productVariants.length === 0) {
      throw new Error("No product variants found");
    }

    logProgress(`Found ${productVariants.length} product variants`, 1);

    // PHASE 2: API Data Collection and Processing
    logProgress("Starting Phase 2: API Data Collection...", 2);

    // Establish API session
    const session = await establishApiSession();

    await collectApiProducts(productVariants, session, context);
  } catch (error) {
    // The worker reports the first ERROR line in the daily operations email.
    logError(error instanceof Error ? error.message : String(error), error);
    throw error;
  }
}

// ------------------------------------ //
// --------- MAIN EXECUTION ----------- //
// ------------------------------------ //

const argv = yargs(hideBin(process.argv))
  .command('metadata', 'Output scraper metadata as JSON')
  .command('scrape', 'Run the scraper', (yargs) => {
    return yargs.option('context', {
      type: 'string',
      description: 'JSON string containing execution context',
      demandOption: true,
    });
  })
  .demandCommand(1, 'You must provide a command: metadata or scrape')
  .strict()
  .help()
  .parseSync();

(async () => {
  if (argv._[0] === 'metadata') {
    try {
      console.log(JSON.stringify(getMetadata()));
    } catch (e) {
      logError('Error generating metadata', e);
      throw e;
    }
  } else if (argv._[0] === 'scrape') {
    if (!argv.context) {
      throw new Error('Missing --context argument for scrape command');
    }

    try {
      let contextData: ScriptContext;
      const contextString = argv.context as string;

      try {
        const jsonContext = Buffer.from(contextString, 'base64').toString('utf-8');
        contextData = JSON.parse(jsonContext) as ScriptContext;
      } catch (_decodeError) {
        try {
          contextData = JSON.parse(contextString) as ScriptContext;
        } catch (_parseError) {
          throw new Error(`Failed to parse context: tried Base64 decoding and direct JSON parsing, both failed.`);
        }
      }

      await scrape(contextData);
    } catch (e) {
      if (e instanceof SyntaxError) {
        logError('Failed to parse context JSON', e);
      } else {
        logError('Unhandled error during scrape execution', e);
      }
      throw e;
    }
  }
})().catch(e => {
  logError('Unhandled top-level error', e);
  throw e;
});
