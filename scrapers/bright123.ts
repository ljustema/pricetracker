/**
 * PriceTracker - Bright123 Product Scraper
 *
 * Sequential scraper for bright123.se with an hourly catalog plan and bounded previews.
 * This scraper discovers product URLs through sitemaps and extracts product data.
 *
 * STOCK TRACKING UPDATE (2025-06-27):
 * - Added stock status extraction from .stockInfo > .stock elements
 * - Handles Swedish stock status text like "Finns i lager. 1-3 arbetsdagar" and "Beställningsvara. ca 1-2 veckor"
 * - Stock data is stored in temp_competitors_scraped_data for processing by database functions
 *
 */

// ------------------------------------ //
// ------- CONFIGURATION SECTION ------ //
// ------------------------------------ //

const CONFIG = {
    // Site information
    SITE: {
      NAME: "Bright123",
      BASE_URL: "https://www.bright123.se",
      LANGUAGE: "sv",
    },

    // Collection strategy configuration
    COLLECTION_STRATEGY: {
      TYPE: "scraping", // This scraper uses web scraping

      // Scraping settings
      SCRAPING: {
        // URL discovery method
        URL_DISCOVERY: {
          METHOD: "sitemap", // Uses sitemaps to discover product URLs

          // Sitemap settings
          SITEMAP: {
            INDEX_URL: "https://www.bright123.se/sv/sitemap-articles-1.xml",
            PRODUCT_URL_FILTER: "/articles/", // String that identifies a product URL
          },
        }
      }
    },

    // Product data extraction settings
    PRODUCT_EXTRACTION: {
      // CSS selectors for extracting product data
      SELECTORS: {
        NAME: "h1 span[itemprop='name']",
        PRICE: {
          CONTAINER: "div.priceContainer",
          DISCOUNT_PRICE: "span.discountPrice span[itemprop='price']",
          REGULAR_PRICE: "span.price span[itemprop='price']"
        },
        CURRENCY: null, // Default to SEK
        SKU: "table.attributes", // Need to find rows that contain "Leverantörens artikelnummer"
        BRAND: "h1 span.trademark a",
        EAN: "table.attributes", // Need to find rows that contain "EAN-kod"
        IMAGE_URL: "div.articleImage img[itemprop='image']",
        DESCRIPTION: "div.product-description", // This is a placeholder, adjust if needed
        AVAILABILITY: {
          SELECTOR: ".product-stock-status span", // This is a placeholder, adjust if needed
          IN_STOCK_TEXT: ["I lager", "På lager"],
          OUT_OF_STOCK_TEXT: ["Utgången produkt", "Slut i lager"],
        }
      },

      // JSON-LD schema.org extraction settings
      SCHEMA_ORG: {
        ENABLED: true,
        SCRIPT_SELECTOR: "script[type='application/ld+json']"
      },
    },

    // Performance settings
    PERFORMANCE: {
      MAX_CONCURRENCY: 1,
      BATCH_SIZE: 100,
      REQUEST_TIMEOUT: 30, // Seconds, including reading the body
      MAX_PAGES: 600, // At five seconds per page, leave time for slow responses and the rest of the queue
      DISCOVERY_PAGES: 12,
      REQUEST_DELAY: 5000, // Milliseconds between request starts, including discovery
      RUN_LIMIT_MS: 105 * 60 * 1000, // Leave time for the worker to flush and report
    },

    // Filtering settings
    FILTERING: {
      ENABLED: false, // Will be set to true if filtering is enabled in context
      BY_BRAND: {
        ENABLED: false, // Will be set based on context
        BRANDS: [] as string[] // Will be populated from context
      },
      BY_OWN_PRODUCTS: {
        ENABLED: false, // Will be set based on context
        EANS: [] as string[], // Will be populated from context
        SKU_BRANDS: [] as { sku: string; brand: string }[] // Will be populated from context
      }
    },

    // Testing/validation settings
    TEST_SETTINGS: {
      TEST_MODE_LIMIT: 20, // Number of products to process in test mode
      VALIDATION_MODE_LIMIT: 20 // Number of products to process in validation mode
    }
  };

  // ------------------------------------ //
  // ------- DEPENDENCIES SECTION ------- //
  // ------------------------------------ //

  import { gzipSync, gunzipSync } from 'node:zlib';
  import { RequestList, Configuration } from 'crawlee';
  import { XMLParser, XMLValidator } from 'fast-xml-parser';
  import * as cheerio from 'cheerio';
  import yargs from 'yargs';
  import { hideBin } from 'yargs/helpers';

  // ------------------------------------ //
  // ------- INTERFACES SECTION --------- //
  // ------------------------------------ //

  interface ScriptContext {
    activeBrandNames?: string[];
    filterByActiveBrands?: boolean;
    ownProductEans?: string[];
    ownProductSkuBrands?: { sku: string; brand: string }[];
    scrapeOnlyOwnProducts?: boolean;
    isTestRun?: boolean;
    isValidation?: boolean;
    run_id?: string;
    brightCatalog?: BrightPlan | { known: string[]; seen: string[]; skus: string[] };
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
    raw_data: Record<string, any> | null;
  }

  interface ScrapedProductData {
    name: string;
    competitor_price: number | null; // Updated field name to match temp_competitors_scraped_data table
    currency_code: string | null; // Updated field name to match temp_competitors_scraped_data table, allow null for database default
    competitor_url: string; // Updated field name to match temp_competitors_scraped_data table
    sku: string | null;
    brand: string | null;
    ean: string | null;
    image_url: string | null;
    is_available: boolean;
    description?: string | null;
    raw_price?: string | null;
    stock_quantity?: number | null; // Stock quantity for temp_competitors_scraped_data
    stock_status?: string | null; // Stock status for temp_competitors_scraped_data
    availability_date?: Date | null; // Availability date for temp_competitors_scraped_data
    raw_stock_data?: Record<string, any> | null; // Raw stock data for debugging
    stock_data?: StockData | null; // New structured stock data to match worker expectations
    raw_data?: Record<string, string | number | boolean | null> | null; // Custom fields data - specifications from attributes table
  }

  interface ScriptMetadata {
    name: string;
    version: string;
    description: string;
    target_url: string;
    required_libraries: string[];
    batch_size?: number;
    max_concurrency?: number;
    collection_strategy: 'api' | 'scraping';
    catalog_plan: 'bright123_v2';
    adaptive_pacing: true;
  }

  // ------------------------------------ //
  // --------- LOGGING SECTION ---------- //
  // ------------------------------------ //

  function logProgress(message: string, phase?: number): void {
    // If phase is provided, include it in the message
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
    const metadata: ScriptMetadata = {
      name: "Bright123 Crawlee Scraper",
      version: "2.0.1",
      description: "Paced hourly verification of own products with rotating brand listings and supplier reference discovery.",
      target_url: CONFIG.SITE.BASE_URL,
      required_libraries: ["crawlee", "cheerio", "fast-xml-parser", "yargs"],
      batch_size: CONFIG.PERFORMANCE.BATCH_SIZE,
      max_concurrency: CONFIG.PERFORMANCE.MAX_CONCURRENCY,
      collection_strategy: "scraping",
      catalog_plan: "bright123_v2",
      adaptive_pacing: true
    };
    return metadata;
  }

  // ------------------------------------ //
  // ----- CONFIGURATION FUNCTION ------- //
  // ------------------------------------ //

  function configureCrawleeStorage(): Configuration {
    try {
      // Create a new Configuration instance explicitly for memory storage
      const memoryConfig = new Configuration({
        persistStorage: false, // Use memory-only storage to avoid permission issues
      });

      // Set global configuration to use memory storage
      Configuration.getGlobalConfig().set('persistStorage', false);
      Configuration.getGlobalConfig().useStorageClient(memoryConfig.getStorageClient());

      logProgress(`Created minimal Crawlee Configuration for memory-only storage.`);
      return memoryConfig;
    } catch (error) {
      console.error("ERROR: Failed to configure Crawlee storage settings. Details:", error);
      throw error;
    }
  }

  // ------------------------------------ //
  // ----- URL DISCOVERY METHODS -------- //
  // ------------------------------------ //

  // One transport for the sitemap and details. A status such as 429 ends
  // the run before any other URL is requested.
  function createBrightReader(gap = CONFIG.PERFORMANCE.REQUEST_DELAY, budget = CONFIG.PERFORMANCE.RUN_LIMIT_MS) {
    const { REQUEST_TIMEOUT } = CONFIG.PERFORMANCE;
    const deadline = Date.now() + budget;
    let nextStart = 0;
    return async (url: string, accept: string): Promise<string> => {
      if (nextStart >= deadline) throw new Error('Bright123 collection time limit reached');
      const delay = nextStart - Date.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Bright123 collection time limit reached');
      nextStart = Date.now() + gap;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(Math.min(remaining, REQUEST_TIMEOUT * 1000)),
        redirect: 'manual',
        headers: { Accept: accept, 'User-Agent': 'PriceTracker/1.3' }
      });
      const after = response.headers.get('retry-after');
      if (response.status !== 200 || after !== null) {
        await response.body?.cancel().catch(() => undefined);
        throw Object.assign(new Error('Bright123 HTTP ' + response.status + (after ? ' (Retry-After: ' + after + ')' : '')),
          {status: response.status, retryAfter: after});
      }
      const text = await response.text();
      if (!text.trim() && accept !== 'text/html') throw new Error('Bright123 returned an empty response');
      if (/<title\b[^>]*>[^<]*(?:too many requests|just a moment|access denied|captcha|rate limit|forbidden|åtkomst nekad|för många förfrågningar)/i.test(text) ||
          /<(?:h1|h2)\b[^>]*>\s*(?:access denied|too many requests|captcha|för många förfrågningar|åtkomst nekad)|(?:id|class)=["'](?:cf-challenge|challenge-form|g-recaptcha|h-captcha)["']/i.test(text)) {
        throw Object.assign(new Error('Bright123 returned an access block page'), {accessBlock: true});
      }
      return text;
    };
  }

  // Validate raw XML before parsing. A truncated sitemap must not turn into
  // an apparently complete short list via a tolerant HTML parser.
  function readBrightSitemap(xml: string): Map<string, string> {
    if (XMLValidator.validate(xml) !== true) throw new Error('Invalid or incomplete Bright123 sitemap XML');
    const parser = new XMLParser({
      ignoreAttributes: false, removeNSPrefix: true, processEntities: false, parseTagValue: false
    });
    const entries = parser.parse(xml).urlset?.url;
    const urls = new Map<string, string>();
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      if (typeof entry?.loc !== 'string' || !entry.loc.trim()) {
        throw new Error('Bright123 sitemap contains a missing or invalid location');
      }
      const url = new URL(entry.loc.trim().replace(/&amp;/g, '&'));
      if (![CONFIG.SITE.BASE_URL, 'https://bright123.se'].includes(url.origin) ||
          url.username || url.password || !url.pathname.includes(CONFIG.COLLECTION_STRATEGY.SCRAPING.URL_DISCOVERY.SITEMAP.PRODUCT_URL_FILTER)) {
        throw new Error('Unexpected Bright123 product location');
      }
      url.hash = '';
      if (!urls.has(url.href)) urls.set(url.href, String(entry['@_ref'] ?? '').trim());
    }
    if (!urls.size) throw new Error('Bright123 discovery returned no product URLs');
    return urls;
  }

  // Only the fresh sitemap supplies request targets. Database URLs and
  // supplier references are ordering hints, never identity or price evidence.
  function planBrightPages(entries: Map<string, string>, context: ScriptContext) {
    const urls = [...entries.keys()];
    if (context.isValidation || context.isTestRun) {
      const limit = context.isValidation ? CONFIG.TEST_SETTINGS.VALIDATION_MODE_LIMIT : CONFIG.TEST_SETTINGS.TEST_MODE_LIMIT;
      return urls.slice(0, limit);
    }
    const { MAX_PAGES, DISCOVERY_PAGES } = CONFIG.PERFORMANCE;
    if (urls.length <= MAX_PAGES && !context.brightCatalog) return urls;
    const catalog = context.brightCatalog;
    if (!catalog || !('skus' in catalog) || !Array.isArray(catalog.known) || !Array.isArray(catalog.seen) || !Array.isArray(catalog.skus)) {
      throw new Error('Missing Bright123 catalog plan');
    }
    const known = [...new Set(catalog.known.filter(url => entries.has(url)))];
    if (catalog.known.length && !known.length) throw new Error('No known Bright123 links found in sitemap');
    const refresh = known.slice(0, MAX_PAGES);
    const seen = new Set([...known, ...catalog.seen]);
    const key = (sku: string) => sku.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const skus = new Set(catalog.skus.map(key).filter(Boolean));
    const likely: string[] = [], other: string[] = [];
    for (const [url, ref] of entries) {
      if (seen.has(url)) continue;
      // Bright123 often prepends two brand letters to the supplier SKU.
      const candidate = skus.has(key(ref)) || (/^[A-ZÅÄÖ]{2}/i.test(ref) && skus.has(key(ref.slice(2))));
      (candidate ? likely : other).push(url);
    }
    // Rotate even when a candidate had no usable identifiers on a prior day.
    const day = Math.floor(Date.now() / 86400000);
    function rotate(pool: string[]) {
      if (!pool.length) return pool;
      const start = (day * DISCOVERY_PAGES) % pool.length;
      return pool.slice(start).concat(pool.slice(0, start));
    }
    const budget = Math.min(DISCOVERY_PAGES, MAX_PAGES - refresh.length);
    const candidates = rotate(likely), rest = rotate(other);
    const primary = Math.min(candidates.length, Math.max(0, budget - 2));
    const discover = [...candidates.slice(0, primary), ...rest, ...candidates.slice(primary)].slice(0, budget);
    logProgress('Bright123 plan: ' + refresh.length + '/' + known.length + ' known own links, ' +
      discover.length + ' discovery links, ' + (new Set(catalog.known).size - known.length) + ' absent from sitemap', 1);
    return refresh.concat(discover);
  }

  // ------------------------------------ //
  // ---- CUSTOM FIELDS EXTRACTION ------ //
  // ------------------------------------ //

  /**
   * Extract custom fields from Bright123's attributes table
   * This extracts all the product specifications from the attributes table
   */
  function extractBright123AttributeFields($: any): Record<string, string | number | boolean | null> {
    const customFields: Record<string, string | number | boolean | null> = {};

    try {
      // Look for the attributes table
      const attributeTable = $('table.attributes');

      if (attributeTable.length === 0) {
        return customFields;
      }

      const rows = attributeTable.find('tr');

      rows.each((_index: number, row: any) => {
        const $row = $(row);
        const cells = $row.find('td');

        if (cells.length === 2) {
          const title = $(cells[0]).text().trim();
          const value = $(cells[1]).text().trim();

          // Skip empty values
          if (!title || !value) {
            return;
          }

          // Skip fields we already extract as main fields
          if (title === 'EAN-kod' || title === 'Leverantörens artikelnummer' || title === 'Varumärke' || title === 'Artikelnummer') {
            return;
          }

          // Clean up the key - remove colons, convert to snake_case
          let key = title
            .replace(/[:\s]+$/, '') // Remove trailing colons and spaces
            .toLowerCase()
            .replace(/[^a-z0-9åäöÅÄÖ]+/g, '_') // Replace non-alphanumeric with underscores (including Swedish chars)
            .replace(/^_+|_+$/g, '') // Remove leading/trailing underscores
            .replace(/_+/g, '_'); // Replace multiple underscores with single

          // Try to convert value to appropriate type
          let processedValue: string | number | boolean | null = value;

          // Check for boolean values (Swedish)
          if (value.toLowerCase() === 'ja' || value.toLowerCase() === 'yes' || value.toLowerCase() === 'true') {
            processedValue = true;
          } else if (value.toLowerCase() === 'nej' || value.toLowerCase() === 'no' || value.toLowerCase() === 'false') {
            processedValue = false;
          } else {
            // Try to parse as number for measurements (but keep original if it contains units)
            const numericMatch = value.match(/^(\d+(?:[.,]\d+)?)\s*([a-zA-ZåäöÅÄÖ%]*)\s*$/);
            if (numericMatch) {
              const numericValue = parseFloat(numericMatch[1].replace(',', '.'));
              const unit = numericMatch[2];

              if (!isNaN(numericValue)) {
                if (!unit || unit === '') {
                  // Pure number, convert to number
                  processedValue = numericValue;
                } else {
                  // Has units, keep as string but clean it up
                  processedValue = `${numericValue}${unit}`;
                }
              }
            }
          }

          customFields[key] = processedValue;
        }
      });

    } catch (error) {
      logError('Error extracting attribute fields', error);
    }

    return customFields;
  }

  // ------------------------------------ //
  // ---- PRODUCT DATA EXTRACTION ------- //
  // ------------------------------------ //

  // Read one complete amount. parseFloat("1 299,50") would silently return 1.
  function parsePrice(priceText: string | null | undefined): number | null {
    if (!priceText) return null;
    const value = priceText.trim().replace(/\s*(?:kr\.?|SEK|:-)$/i, '').trim();
    if (!/^(?:\d+|\d{1,3}(?:\s+\d{3})+)(?:[,.]\d{1,2}0*)?$/.test(value)) return null;
    const price = Number(value.replace(/\s/g, '').replace(',', '.'));
    return Number.isFinite(price) && price > 0 ? price : null;
  }

  // ------------------------------------ //
  // ------ STOCK DATA EXTRACTION ------- //
  // ------------------------------------ //

  /**
   * Extract stock data from Bright123 product pages
   * Handles stock status text from .stockInfo > .stock elements
   */
  function extractStockData($: any, url: string): StockData | null {
    const stockData: StockData = {
      quantity: null,
      status: null,
      availability_date: null,
      total_stock: null,
      combinations_stock: null,
      raw_data: null
    };

    try {
      // Initialize raw data object to store all stock-related information
      const rawStockInfo: Record<string, any> = {};

      // --- Extract stock status from Bright123's stock display ---
      // Look for stock information in .stockInfo > .stock elements
      const stockInfoDiv = $('.stockInfo');
      if (stockInfoDiv.length > 0) {
        const stockElement = stockInfoDiv.find('.stock');
        if (stockElement.length > 0) {
          const stockText = stockElement.text().trim();
          if (stockText) {
            stockData.status = stockText;
            rawStockInfo.status_source = '.stockInfo > .stock';
            rawStockInfo.original_status = stockText;
            rawStockInfo.stock_element_classes = stockElement.attr('class');
          }
        }
      }

      // Fallback: look for other stock status indicators
      if (!stockData.status) {
        const statusSelectors = [
          '.stock-status',
          '.availability-status',
          '.product-availability',
          '.stock-info',
          '.stock'
        ];

        for (const selector of statusSelectors) {
          const element = $(selector);
          if (element.length > 0) {
            const statusText = element.text().trim();
            if (statusText) {
              stockData.status = statusText;
              rawStockInfo.status_source = selector;
              rawStockInfo.original_status = statusText;
              break;
            }
          }
        }
      }

      // --- Store all raw data for debugging and future improvements ---
      // Collect all stock-related text for analysis
      rawStockInfo.all_stock_text = {
        stockInfo_div: $('.stockInfo').text().trim(),
        stock_elements: $('.stock, .inventory, .availability').map((_: number, el: any) => $(el).text().trim()).get(),
        delivery_info: $('.delivery-info, .shipping-info').text().trim()
      };

      // Only set raw_data if we found any stock information
      if (Object.keys(rawStockInfo).length > 0) {
        stockData.raw_data = rawStockInfo;
      }

      return stockData;
    } catch (error) {
      logError(`Error extracting stock data from ${url}`, error);
      return null;
    }
  }

  /**
   * Extracts product data from a page
   */
  async function extractProductData($: any, url: string): Promise<ScrapedProductData | null> {
    try {
      // Initialize product data with defaults
      let productData: ScrapedProductData = {
        name: '',
        competitor_price: null,
        currency_code: 'SEK',
        competitor_url: url, // Updated field name to match temp_competitors_scraped_data table
        sku: null,
        brand: null,
        ean: null,
        image_url: null,
        is_available: true, // Default to true unless found otherwise
        description: null,
        raw_price: null,
        stock_quantity: null,
        stock_status: null,
        availability_date: null,
        raw_stock_data: null,
        stock_data: null,
        raw_data: null
      };

      // Extract product name
      const nameEl = $(CONFIG.PRODUCT_EXTRACTION.SELECTORS.NAME);
      if (nameEl.length > 0) {
        productData.name = nameEl.text().trim();
      }

      // Parse discount and regular price spans separately. Desktop and mobile
      // duplicates must agree. Combining their text could invent a new price.
      const selectors = CONFIG.PRODUCT_EXTRACTION.SELECTORS.PRICE;
      // Accessory cards also use priceContainer. Never use one to fill in
      // a missing price or override the price on the main product.
      const box = $('.articleInfoBuyBox');
      const priceContainer = box.length ? box.children(selectors.CONTAINER) : $(selectors.CONTAINER);
      const offerUrls = priceContainer.find('[itemprop="offers"] [itemprop="url"][content]');
      if (offerUrls.toArray().some((el: any) => $(el).attr('content')?.trim() !== url)) {
        logProgress('Bright123 offer URL mismatch at ' + url, 2);
        return null;
      }
      const currencies = priceContainer.find('[itemprop="priceCurrency"]');
      if (currencies.toArray().some((el: any) =>
        ($(el).attr('content') || $(el).text()).trim().toUpperCase() !== 'SEK')) return null;
      const discounts = priceContainer.find(selectors.DISCOUNT_PRICE);
      const amounts = discounts.length ? discounts : priceContainer.find(selectors.REGULAR_PRICE);
      for (const element of amounts.toArray()) {
        if (/från/i.test($(element).parent().text())) return null;
        const raw = $(element).attr('content')?.trim() || $(element).text().trim();
        if (!raw) continue;
        const price = parsePrice(raw);
        if (price === null) {
          logProgress('Bright123 invalid price at ' + url, 2);
          return null;
        }
        if (productData.competitor_price !== null && productData.competitor_price !== price) {
          logProgress('Bright123 conflicting prices at ' + url, 2);
          return null;
        }
        productData.competitor_price = price;
        productData.raw_price = raw;
      }

      // Extract brand
      const brandEl = $(CONFIG.PRODUCT_EXTRACTION.SELECTORS.BRAND);
      if (brandEl.length > 0) {
        productData.brand = brandEl.text().trim();
      }

      // Extract image URL
      const imgEl = $(CONFIG.PRODUCT_EXTRACTION.SELECTORS.IMAGE_URL);
      if (imgEl.length > 0) {
        let imgSrc = imgEl.attr('src');

        if (imgSrc) {
          // Ensure absolute URL
          if (imgSrc.startsWith('/')) {
            imgSrc = `${CONFIG.SITE.BASE_URL}${imgSrc}`;
          } else if (!imgSrc.startsWith('http')) {
            imgSrc = `${CONFIG.SITE.BASE_URL}/${imgSrc}`;
          }

          productData.image_url = imgSrc;
        }
      }

      // Extract SKU and EAN from attribute table
      const attributeTable = $(CONFIG.PRODUCT_EXTRACTION.SELECTORS.SKU);
      if (attributeTable.length > 0) {
        let conflict = false;
        const rows = attributeTable.find('tr');
        rows.each((_: number, row: any) => {
          const cells = $(row).find('td');
          if (cells.length === 2) {
            const title = $(cells[0]).text().trim();
            const value = $(cells[1]).text().trim();
            if (!value) return;
            if (title === 'EAN-kod') {
              if (productData.ean && productData.ean !== value) conflict = true;
              productData.ean = value;
            } else if (title === 'Leverantörens artikelnummer') {
              if (productData.sku && productData.sku !== value) conflict = true;
              productData.sku = value;
            }
          }
        });
        if (conflict) return null;
      }

      // Extract custom fields from attributes table (specifications)
      const customFields = extractBright123AttributeFields($);
      if (Object.keys(customFields).length > 0) {
        productData.raw_data = customFields;
      }

      // Extract stock data
      const stockData = extractStockData($, url);
      if (stockData) {
        // Set the stock_data object to match worker expectations
        productData.stock_data = {
          quantity: stockData.quantity,
          status: stockData.status,
          availability_date: stockData.availability_date,
          total_stock: null,
          combinations_stock: null,
          raw_data: stockData.raw_data
        };

        // Also set individual fields for backward compatibility
        productData.stock_quantity = stockData.quantity;
        productData.stock_status = stockData.status;
        productData.availability_date = stockData.availability_date;
        productData.raw_stock_data = stockData.raw_data;
      }

      // If no name or price found, extraction failed
      if (!productData.name || productData.competitor_price === null) {
        const missing = [!productData.name ? 'product name' : '', productData.competitor_price === null ? 'price' : ''];
        logProgress('Bright123 missing ' + missing.filter(Boolean).join(' and ') + ' at ' + url, 2);
        return null;
      }

      return productData;
    } catch (error) {
      logError(`Error extracting product data from ${url}`, error);
      return null;
    }
  }

  // ------------------------------------ //
  // ------- FILTERING METHODS ---------- //
  // ------------------------------------ //

  /**
   * Checks if a product passes all active filters
   */
  // Match the database identifier rules before emitting rows. Products without
// a usable EAN or brand + supplier SKU are intentionally skipped.
function hasMatchingIdentifiers(product: ScrapedProductData): boolean {
  const ean = (product.ean || '').trim();
  const validEan = /^[0-9]{8,13}$/.test(ean)
    && !(ean.length === 8 && /^(.)\1{7}$/.test(ean))
    && !(ean.length >= 12 && /^(.)\1{11,12}$/.test(ean));
  const brand = (product.brand || '').trim();
  const sku = (product.sku || '').trim();
  return validEan || (!!brand && !!sku && sku !== '-');
}

function productPassesFilters(product: ScrapedProductData, context: ScriptContext): boolean {
  if (!hasMatchingIdentifiers(product)) return false;
    // Skip filtering if not enabled
    if (!CONFIG.FILTERING.ENABLED) {
      return true;
    }

    // Filter by brand
    if (CONFIG.FILTERING.BY_BRAND.ENABLED &&
        context.filterByActiveBrands &&
        context.activeBrandNames &&
        context.activeBrandNames.length > 0 &&
        product.brand) {

      const brandMatches = context.activeBrandNames.some(
        activeBrand => product.brand?.toLowerCase().includes(activeBrand.toLowerCase()) || false
      );

      if (!brandMatches) {
        return false;
      }
    }

    // Filter by own products
    if (CONFIG.FILTERING.BY_OWN_PRODUCTS.ENABLED && context.scrapeOnlyOwnProducts) {
      // Check if product matches by EAN
      const eanMatch = product.ean &&
                       context.ownProductEans &&
                       context.ownProductEans.includes(product.ean);

      // Check if product matches by SKU+Brand
      const skuBrandMatch = product.sku &&
                            product.brand &&
                            context.ownProductSkuBrands &&
                            context.ownProductSkuBrands.some(item =>
                              item.sku === product.sku &&
                              item.brand.toLowerCase() === (product.brand?.toLowerCase() || '')
                            );

      if (!eanMatch && !skuBrandMatch) {
        return false;
      }
    }

    // All filters passed
    return true;
  }

async function readDetail(read: Reader, url: string, known: boolean,
                          summary: {retriedProduct: number}, requireCanonical = false, deferred?: Map<string, number>) {
  // A broken HTTP 200 response may lack both canonical and Open Graph
  // tags. Only a known URL also present in today's sitemap qualifies
  // for recovery in that case. The new response must stand on its own.
  function confirmed($: ReturnType<typeof cheerio.load>, url: string) {
    const canonical = $('link[rel="canonical"]');
    return canonical.length === 1 && canonical.attr('href') === url &&
      $('meta[property="og:type"][content="product"]').length > 0;
  }
  const html = await read(url, 'text/html');
  const $ = cheerio.load(html);
  let product = requireCanonical && !confirmed($, url) ? null : await extractProductData($, url);
  if (!product && !summary.retriedProduct) {
    const identified = confirmed($, url);
    const canonical = $('link[rel="canonical"]').attr('href');
    const partial = known && !identified &&
      (!canonical || canonical === url) &&
      !$(CONFIG.PRODUCT_EXTRACTION.SELECTORS.NAME).text().trim() &&
      !$('.articleInfoBuyBox [itemprop="price"]').length;
    if (identified || partial) {
      summary.retriedProduct++;
      logProgress('Bright123 retrying unreadable product at ' + url +
        (partial ? ' (unconfirmed response, length ' + html.length + ')' : ''), 2);
      if (partial) await new Promise(resolve => setTimeout(resolve, 15000));
      const retry = cheerio.load(await read(url, 'text/html'));
      if (confirmed(retry, url)) {
        product = await extractProductData(retry, url);
        if (product && !hasMatchingIdentifiers(product)) product = null;
      } else {
        logProgress('Bright123 could not confirm retried page at ' + url, 2);
      }
    }
  }
  return product;
}

type BrightCard = {
  url: string;
  ref: string;
  brand: string;
  name: string;
  price: number | null;
  stock: string | null;
};

function isBrightListing(url: string): boolean {
  return /^https:\/\/www\.bright123\.se\/sv\/trademarks\/[a-z\d][a-z\d_-]*(?:\?page=[1-9]\d{0,3})?$/.test(url);
}

function readBrightListing(html: string, url: string): {next?: string; cards: BrightCard[]} {
  if (!isBrightListing(url)) return {cards: []};
  const $ = cheerio.load(html);
  const {origin, pathname, searchParams} = new URL(url);
  const brandUrl = origin + pathname;
  const absolute = (href = '') => href.startsWith('/') ? origin + href : href;
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
  const canonical = $('head link[rel="canonical"]');
  if (canonical.length && (canonical.length !== 1 ||
      ![url, brandUrl].includes(absolute(canonical.attr('href'))))) return {cards: []};

  // Other shopWindow widgets on this page show recommendations, not the brand's list.
  const grid = $('#trademarkWrapper .articlelistviewcontainer[data-impressionlist="Varumärke"] > [id$="_alvTrademark_alvUpd"] > .shopWindow');
  if (grid.length !== 1) return {cards: []};
  const links = $('head link[rel="next"]');
  const expected = brandUrl + '?page=' + (Number(searchParams.get('page') || 1) + 1);
  const link = links.attr('href');
  const next = links.length === 1 && isBrightListing(expected) &&
    (absolute(link) === expected || link === expected.slice(brandUrl.length)) ? expected : undefined;

  function priceOf(info: ReturnType<typeof $>): number | null {
    const box = info.children('.priceContainer');
    const current = box.children('span.discount, span.price');
    const former = box.children('.regularPrice');
    if (box.length !== 1 || current.length !== 1 || current.children().length ||
        former.length > 1 || (former.length && !current.hasClass('discount'))) return null;
    // Do not turn "från 99 kr", a range or a second visible amount into a single price.
    const extra = box.clone();
    extra.children('span.discount, span.price, .regularPrice').remove();
    if (clean(extra.text()) || current.is('[hidden], [aria-hidden="true"], .fromPrice') ||
        /från/i.test([box.attr('title'), current.attr('title'), current.attr('aria-label')].join(' '))) return null;
    const raw = clean(current.text());
    if (!/(?:kr\.?|SEK)$/i.test(raw)) return null;
    const price = parsePrice(raw);
    if (former.length) {
      const was = clean(former.text()).replace(/^\((.*)\)$/, '$1');
      const reference = /(?:kr\.?|SEK)$/i.test(was) ? parsePrice(was) : null;
      if (price === null || reference === null || price > reference) return null;
    }
    return price;
  }

  const byUrl = new Map<string, BrightCard>();
  const byRef = new Map<string, string>();
  const conflicts = new Set<string>();
  const rejectedRefs = new Set<string>();
  grid.children('.grid-unit').children('.grid-unit-inner').children('.item').each((_, node) => {
    const item = $(node);
    const info = item.children('.itemInfo');
    const trademark = info.children('a.trademarktitle');
    const title = info.children('.title').children('a');
    if (info.length !== 1 || title.length !== 1 || trademark.length !== 1 ||
        absolute(trademark.attr('href')) !== brandUrl) return;
    const productUrl = absolute(title.attr('href'));
    const ref = title.attr('data-artid')?.trim();
    const name = clean(title.text());
    const brand = clean(trademark.text());
    if (!/^https:\/\/www\.bright123\.se\/sv\/articles\/\d+\.\d+\.\d+\/[A-Za-z0-9_-]+$/.test(productUrl) ||
        !ref || !name || !brand || title.attr('data-navlist') !== 'true') return;
    // Thumbnail, title and buy button must identify the same article.
    if (item.find('a[data-artid], a[data-navlist="true"], a.buyNowBtn').toArray().some(el =>
      absolute($(el).attr('href')) !== productUrl || $(el).attr('data-artid')?.trim() !== ref)) return;

    const status = info.children('.buyContainer').children('.stock');
    const stock = status.length === 1 ? clean(status.text()) || null : null;
    const card = {url: productUrl, ref, brand, name, price: priceOf(info), stock};
    const prior = byUrl.get(productUrl);
    if (prior && (prior.ref !== ref || prior.brand !== brand || prior.name !== name ||
        prior.price !== card.price || prior.stock !== stock)) conflicts.add(productUrl);
    if (byRef.has(ref) && byRef.get(ref) !== productUrl) rejectedRefs.add(ref);
    byRef.set(ref, productUrl);
    byUrl.set(productUrl, card);
  });
  const cards = [...byUrl.values()].filter(c => !conflicts.has(c.url) && !rejectedRefs.has(c.ref));
  return {next, cards};
}

const HOUR = 3600000;
const DAY = 24 * HOUR;
const LEVELS = [50, 100, 200, 300, 400];
const ARTICLE = /^https:\/\/www\.bright123\.se\/sv\/articles\/\d+\.\d+\.\d+\/[A-Za-z0-9_-]+$/;
const BRAND_MAP = CONFIG.SITE.BASE_URL + '/sv/sitemap-trademarks.xml';
const XML = 'application/xml,text/xml';
const skuKey = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');
const brandKey = (name: string) => skuKey(name.normalize('NFKD'));
const referenceParts = (ref: string) => /^[A-ZÅÄÖ]{2}/i.test(ref) ? [ref, ref.slice(2)] : [ref];

type Own = {id: string; sku: string | null; ean: string | null; brandId: string};
type Known = {url: string; productId: string; verifiedAt: string | null; checkedAt: string | null};
type Detail = {id: string; at: number; ref: string; price: number; sku: string; ean: string; brand: string};
interface BrightState {
  version: 1;
  target?: number;
  since?: number;
  successes?: number;
  usage?: {at: number; count: number}[];
  mapAt?: number;
  sitemap?: string;
  listings?: string[];
  details?: string;
  deferred?: {url: string; until: number}[];
}
interface BrightPlan {
  version: 1;
  urlChecks: boolean;
  brands: {id: string; name: string; aliases: string[]}[];
  ownProducts: Own[];
  known: Known[];
  seen: {url: string; verifiedAt?: string | null}[];
  pacing: BrightState;
  blockedUntil: string | null;
}

function indexBright(plan: BrightPlan) {
  const brands = new Map<string, string | null>();
  const eans = new Map<string, string | null>();
  const skus = new Map<string, string | null>();
  const hints = new Set<string>();
  const byId = new Map(plan.ownProducts.map(p => [p.id, p]));
  const known = new Map(plan.known.map(k => [k.url, k]));
  const byProduct = new Map(plan.known.map(k => [k.productId, k.url]));
  if (known.size !== plan.known.length || plan.known.some(k => !byId.has(k.productId))) {
    throw new Error('Ambiguous or invalid Bright123 links');
  }
  function unique(map: Map<string, string | null>, key: string, id: string) {
    if (key) map.set(key, map.has(key) && map.get(key) !== id ? null : id);
  }
  // Keep the pack marker separate, even though it is irrelevant when ranking URLs.
  const key = (brand: string, sku: string) => brand + ':' + skuKey(sku) + (sku.trim().endsWith('*') ? '*' : '');
  for (const b of plan.brands) {
    for (const name of [b.name, ...b.aliases]) unique(brands, brandKey(name), b.id);
  }
  for (const p of plan.ownProducts) {
    if (p.ean) unique(eans, p.ean.trim(), p.id);
    if (p.sku && skuKey(p.sku)) {
      unique(skus, key(p.brandId, p.sku), p.id);
      hints.add(skuKey(p.sku));
    }
  }
  function match(row: ScrapedProductData) {
    if (!hasMatchingIdentifiers(row)) return;
    const brand = brands.get(brandKey(row.brand || ''));
    const code = brand && row.sku ? skus.get(key(brand, row.sku)) : undefined;
    const id = row.ean ? eans.get(row.ean) : code;
    if (!id || (row.brand && brand !== byId.get(id)?.brandId) || (code !== undefined && code !== id)) return;
    const own = byId.get(id);
    if (!own || (row.sku && own.sku && row.sku.endsWith('*') !== own.sku.trim().endsWith('*'))) return;
    const expected = known.get(row.competitor_url);
    if (expected && id !== expected.productId) return;
    if (byProduct.has(id) && byProduct.get(id) !== row.competitor_url) return;
    return own;
  }
  function likely(ref: string, brandName?: string) {
    const brand = brandName && brands.get(brandKey(brandName));
    return referenceParts(ref).some(s => brandName ? brand && skus.get(key(brand, s)) : hints.has(skuKey(s)));
  }
  return {known, match, likely, brands, byId};
}

// The daily snapshot is for planning only. Never replay a cached observation.
function pack(value: unknown): string {
  return gzipSync(JSON.stringify(value), {level: 3}).toString('base64');
}
function unpack<T>(data: string): T {
  return JSON.parse(gunzipSync(Buffer.from(data, 'base64'), {maxOutputLength: 8 * 1024 * 1024}).toString('utf8'));
}

type Reader = ReturnType<typeof createBrightReader>;
async function dailyIndex(read: Reader, state: BrightState, index: ReturnType<typeof indexBright>) {
  const cached = state.mapAt && state.mapAt <= Date.now() && Date.now() - state.mapAt < DAY && state.sitemap;
  const entries = cached ? new Map(unpack<[string, string][]>(cached)) :
    readBrightSitemap(await read(CONFIG.COLLECTION_STRATEGY.SCRAPING.URL_DISCOVERY.SITEMAP.INDEX_URL, XML));
  if (!entries.size || [...entries.keys()].some(url => !ARTICLE.test(url))) throw new Error('Unsafe Bright123 article map');
  if (!cached) {
    const xml = await read(BRAND_MAP, XML);
    if (XMLValidator.validate(xml) !== true) throw new Error('Invalid brand sitemap');
    const parser = new XMLParser({ignoreAttributes: false, removeNSPrefix: true, processEntities: false});
    const rows = parser.parse(xml).urlset?.url;
    const brands = new Set<string>();
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      const url = row?.loc;
      const title = String(row?.['@_title'] || '').replace(/&amp;/g, '&');
      if (typeof url === 'string' && isBrightListing(url) && !url.includes('?') &&
          index.brands.get(brandKey(title))) brands.add(url);
    }
    if (!brands.size) throw new Error('No matching Bright123 brand listings');
    // Keep pagination between days, but only for brands in today's sitemap.
    const queue = (state.listings || []).filter(url => isBrightListing(url) && brands.delete(url.split('?')[0]));
    state.listings = queue.concat([...brands]);
    state.sitemap = pack([...entries]);
    state.mapAt = Date.now();
  }
  if (!state.listings?.length || !state.listings.every(isBrightListing)) throw new Error('Invalid brand queue');
  return entries;
}

function brightBudget(state: BrightState, now: number) {
  const target = state.target ?? 100;
  const since = state.since ?? now;
  const usage = (state.usage || []).filter(u => u.at > now - DAY);
  if (!LEVELS.includes(target) || !Number.isFinite(since) ||
      usage.some(u => !Number.isSafeInteger(u.count) || u.count < 0 || !Number.isFinite(u.at))) {
    throw new Error('Invalid Bright123 discovery budget');
  }
  const advance = now - since >= DAY && (state.successes || 0) >= 18 && target < 400;
  state.target = advance ? LEVELS[LEVELS.indexOf(target) + 1] : target;
  state.since = advance ? now : since;
  if (advance) state.successes = 0;
  state.usage = usage;
  const remaining = state.target - usage.reduce((sum, u) => sum + u.count, 0);
  return Math.max(0, Math.min(Math.ceil(state.target / 20), remaining));
}

function pauseBright(state: BrightState, error: unknown) {
  const now = Date.now();
  const status = (error as {status?: number})?.status;
  const after = (error as {retryAfter?: string})?.retryAfter;
  const stop = status === 401 || status === 403 || (error as {accessBlock?: boolean})?.accessBlock;
  const throttled = stop || status === 429 || after != null;
  let delay = stop ? DAY : throttled ? 6 * HOUR : HOUR;
  if (after) {
    const ms = /^\d+$/.test(after.trim()) ? Number(after) * 1000 : Date.parse(after) - now;
    if (Number.isFinite(ms)) delay = Math.max(delay, ms);
  }
  state.target = throttled ? 50 : LEVELS[Math.max(0, LEVELS.indexOf(state.target!) - 1)];
  state.since = now;
  state.successes = 0;
  return new Date(now + delay).toISOString();
}

function listingPrice(card: BrightCard, prior: Detail | undefined, index: ReturnType<typeof indexBright>) {
  const known = index.known.get(card.url);
  // Only a *current* unambiguous card for a previously confirmed article can
  // save a detail request. Changes, expired links and new items need details.
  if (!prior || !known?.verifiedAt || known.productId !== prior.id ||
      prior.at > Date.now() || prior.at < Date.now() - 7 * DAY ||
      !card.price || prior.price !== card.price || prior.ref !== card.ref ||
      card.brand !== prior.brand || !referenceParts(card.ref).includes(prior.sku) ||
      !card.stock || !/\bi lager\b/i.test(card.stock) || /slut|ej i lager|inte i lager/i.test(card.stock)) return;
  const own = index.byId.get(known.productId);
  if (!own || prior.sku !== own.sku || prior.ean !== own.ean) return;
  const row: ScrapedProductData = {
    name: card.name, brand: card.brand, sku: prior.sku, ean: null, image_url: null,
    competitor_url: card.url, competitor_price: card.price, currency_code: 'SEK',
    stock_status: card.stock, is_available: true, raw_data: {source: 'trademark', article: card.ref},
  };
  if (index.match(row)?.id === known.productId) return row;
}

async function collectBright(plan: BrightPlan) {
  const now = Date.now();
  if (plan.version !== 1 || !plan.urlChecks || plan.pacing?.version !== 1 ||
      !plan.brands.length || !plan.ownProducts.length || !Array.isArray(plan.seen) ||
      (plan.blockedUntil && !(Date.parse(plan.blockedUntil) <= now))) {
    throw new Error('Invalid or paused Bright123 catalog');
  }
  const state: BrightState = {...plan.pacing};
  const index = indexBright(plan);
  const allowance = brightBudget(state, now);
  const slow = state.target === 50;
  const transport = createBrightReader(slow ? 12000 : 6000, 40 * 60000);
  const report = {
    status: 'running', target: state.target, checked: 0, prices: 0, known: plan.known.length,
    discovered: 0, absent: 0, likely: 0, listings: 0, cards: 0, listingPrices: 0, changed: 0,
    knownPlanned: 0, newPlanned: 0, attempted: 0, newPrices: 0, filtered: 0,
    missing: 0, invalidProduct: 0, retriedProduct: 0, planned: 0, handled: 0,
  };
  const deferred = new Map((state.deferred || []).filter(d => d.until > now).map(d => [d.url, d.until]));
  // A stale link must not pin the oldest-first queue. Only a clear 404/410
  // without Retry-After can be skipped. All pressure stops the entire pass.
  const read: Reader = async (url, accept) => {
    try {
      return await transport(url, accept);
    } catch (error) {
      const http = error as {status?: number; retryAfter?: string | null};
      if (accept !== 'text/html' || http.retryAfter != null || ![404, 410].includes(http.status || 0)) throw error;
      report.missing++;
      logProgress('Bright123 unavailable URL ' + url + ' (HTTP ' + http.status + ')', 2);
      if (ARTICLE.test(url)) deferred.set(url, Date.now() + DAY);
      return '';
    }
  };
  const details = new Map<string, Detail>(state.details ? unpack(state.details) : []);
  for (const [url, d] of details) {
    if (!index.known.has(url) || d.at < now - 7 * DAY) details.delete(url);
  }
  const checked = new Set<string>();
  const emitted = new Set<string>();
  let blockedUntil: string | null = null;
  function emit(row: ScrapedProductData, product: Own) {
    console.log(JSON.stringify(row));
    emitted.add(product.id);
    report.prices++;
    if (!index.known.has(row.competitor_url)) report.newPrices++;
  }
  try {
    const entries = await dailyIndex(read, state, index);
    report.discovered = entries.size;
    const seen = new Map(plan.seen.map(s => [s.url, Date.parse(s.verifiedAt || '')]));
    const revisit: string[] = [];
    const likely = new Set<string>(), other: string[] = [];
    for (const [url, ref] of entries) {
      if (index.known.has(url) || deferred.has(url)) continue;
      if (seen.has(url)) {
        // An unmatched article can enter our assortment in a later import.
        if (seen.get(url)! < now - 30 * DAY) revisit.push(url);
        continue;
      }
      if (index.likely(ref)) likely.add(url);
      else other.push(url);
    }
    report.likely = likely.size;
    // The catalog RPC orders by the last visit or verification, oldest first.
    const available = plan.known.filter(k => entries.has(k.url));
    report.absent = plan.known.length - available.length;
    if (plan.known.length && !available.length) throw new Error('No known Bright123 links found in sitemap');
    const changed: string[] = [], priority: string[] = [];
    const queue = state.listings!;
    const pages = Math.min(queue.length, slow ? 1 : Math.max(2, Math.min(10, Math.ceil(available.length / 500))));
    for (let i = 0; i < pages; i++) {
      const url = queue[0];
      const listing = readBrightListing(await read(url, 'text/html'), url);
      queue.shift();
      queue.push(listing.next || url.split('?')[0]);
      report.listings++;
      report.cards += listing.cards.length;
      if (!listing.cards.length) logProgress('No unambiguous brand cards at ' + url, 1);
      for (const card of listing.cards) {
        if (entries.get(card.url) !== card.ref || checked.has(card.url) || deferred.has(card.url)) continue;
        const known = index.known.get(card.url);
        if (!known) {
          if (likely.has(card.url) && card.price && index.likely(card.ref, card.brand)) priority.push(card.url);
          continue;
        }
        const prior = details.get(card.url);
        if (prior && card.price && card.price !== prior.price) {
          changed.push(card.url);
          continue;
        }
        if (Date.parse(known.verifiedAt || '') > now - 12 * HOUR || report.listingPrices >= 160) continue;
        const row = listingPrice(card, prior, index);
        if (row && !emitted.has(known.productId)) {
          emit(row, index.byId.get(known.productId)!);
          checked.add(card.url);
          report.listingPrices++;
        }
      }
    }
    // Reserve capacity for the oldest links even if many prices change at once.
    // 36 hourly passes leave headroom for scheduling delays and pauses before 72h.
    const capacity = slow ? 60 : 150;
    const oldest = available.filter(k => !checked.has(k.url) && !deferred.has(k.url));
    const urgent = oldest.filter(k => !k.verifiedAt || Date.parse(k.verifiedAt) < now - 48 * HOUR).length;
    const count = Math.min(capacity, Math.max(Math.ceil(available.length / 36), Math.ceil(urgent / 12)));
    const refresh = [...new Set([...oldest.slice(0, count).map(k => k.url), ...changed])].slice(0, capacity);
    revisit.sort((a, b) => seen.get(a)! - seen.get(b)!);
    const discover = [...new Set([...priority, ...likely, ...other, ...revisit])].slice(0, allowance);
    const planned = [...refresh, ...discover];
    report.changed = changed.length;
    report.knownPlanned = refresh.length;
    report.newPlanned = discover.length;
    report.planned = planned.length;
    logProgress('Bright123 plan: ' + JSON.stringify(report), 1);
    let firstUnreadable: string | undefined;
    for (const url of planned) {
      if (!index.known.has(url)) report.attempted++;
      details.delete(url);
      const row = await readDetail(read, url, index.known.has(url), report, true, deferred);
      report.handled++;
      if (!row && deferred.has(url)) continue;
      if (!row) {
        report.invalidProduct++;
        firstUnreadable ??= url;
        deferred.set(url, Date.now() + 6 * HOUR);
        continue;
      }
      checked.add(url);
      const own = index.match(row);
      if (!own || emitted.has(own.id)) {
        report.filtered++;
        logProgress('No unique own match for ' + url, 2);
      } else {
        emit(row, own);
        if (row.ean && row.sku && row.brand && row.competitor_price && row.ean === own.ean &&
            row.sku === own.sku && referenceParts(entries.get(url)!).includes(row.sku)) {
          details.set(url, {id: own.id, at: Date.now(), ref: entries.get(url)!, price: row.competitor_price,
            sku: row.sku, ean: row.ean, brand: row.brand});
        }
      }
      if (report.handled % 5 === 0 && report.handled < report.planned) {
        logProgress('Processed ' + report.handled + '/' + report.planned + ' products', 2);
      }
    }
    if (firstUnreadable) throw new Error('First unreadable product: ' + firstUnreadable);
    if (!checked.size || (available.length && !report.prices)) throw new Error('No verified Bright123 prices or checks');
    if (report.planned) logProgress('Processed ' + report.handled + '/' + report.planned + ' products', 2);
    state.successes = (state.successes || 0) + 1;
    report.status = 'completed';
  } catch (error) {
    report.status = 'failed';
    blockedUntil = pauseBright(state, error);
    throw new Error('Bright123 incomplete: ' + (error instanceof Error ? error.message : String(error)) +
      '. Paused until ' + blockedUntil);
  } finally {
    if (report.attempted) state.usage!.push({at: Date.now(), count: report.attempted});
    state.deferred = [...deferred].map(([url, until]) => ({url, until}));
    state.details = pack([...details]);
    // The worker limits a checkpoint to 1 MiB. Caches are expendable, pacing is not.
    if (Buffer.byteLength(JSON.stringify(state)) > 980000) delete state.details;
    if (Buffer.byteLength(JSON.stringify(state)) > 980000) delete state.sitemap;
    const urls = [...checked];
    report.checked = urls.length;
    for (let i = 0; i < urls.length; i += 100) {
      console.log(JSON.stringify({type: 'bright123_url_checks', urls: urls.slice(i, i + 100)}));
    }
    console.log(JSON.stringify({type: 'bright123_checkpoint', progress: {...state, report}, blockedUntil}));
    logProgress('Collection summary: ' + JSON.stringify(report), 2);
  }
}

  // ------------------------------------ //
  // ------- MAIN SCRAPE FUNCTION ------- //
  // ------------------------------------ //

  /**
   * Main scraping function that runs the complete process
   */
  async function scrape(context: ScriptContext): Promise<void> {
    // Configure Crawlee storage first
    try {
      configureCrawleeStorage();
      // We don't need to pass this to the crawler anymore in newer Crawlee versions
    } catch (configError) {
      console.error("CRITICAL ERROR: Crawlee storage configuration failed. Exiting.");
      throw new Error("Crawlee storage configuration failed");
    }

    logProgress("Scrape function started");

    // Extract context variables
    const isTestRun = context.isTestRun ?? false;
    const isValidation = context.isValidation ?? false;
    const filterByActiveBrands = context.filterByActiveBrands ?? false;
    const scrapeOnlyOwnProducts = context.scrapeOnlyOwnProducts ?? false;

    // Update the filtering configuration from context
    CONFIG.FILTERING.ENABLED = filterByActiveBrands || scrapeOnlyOwnProducts;
    CONFIG.FILTERING.BY_BRAND.ENABLED = filterByActiveBrands;
    CONFIG.FILTERING.BY_OWN_PRODUCTS.ENABLED = scrapeOnlyOwnProducts;

    // Update filter data in CONFIG
    if (filterByActiveBrands && context.activeBrandNames) {
      CONFIG.FILTERING.BY_BRAND.BRANDS = context.activeBrandNames;
    }

    if (scrapeOnlyOwnProducts) {
      if (context.ownProductEans) {
        CONFIG.FILTERING.BY_OWN_PRODUCTS.EANS = context.ownProductEans;
      }
      if (context.ownProductSkuBrands) {
        CONFIG.FILTERING.BY_OWN_PRODUCTS.SKU_BRANDS = context.ownProductSkuBrands;
      }
    }

    logProgress(`Context: isTestRun=${isTestRun}, isValidation=${isValidation}, filterByActiveBrands=${filterByActiveBrands}`, 1);

    if (!isTestRun && !isValidation && context.brightCatalog && 'version' in context.brightCatalog) {
      return collectBright(context.brightCatalog);
    }
    if (!isTestRun && !isValidation && context.run_id) throw new Error('Missing Bright123 v2 worker context');
    const previewIndex = context.brightCatalog && 'version' in context.brightCatalog
      ? indexBright(context.brightCatalog) : undefined;
    const read = createBrightReader();
    const summary = { discovered: 0, planned: 0, handled: 0, accepted: 0, filtered: 0, invalidProduct: 0, retriedProduct: 0 };
    let firstUnreadableUrl: string | undefined;
    try {
      const xml = await read(CONFIG.COLLECTION_STRATEGY.SCRAPING.URL_DISCOVERY.SITEMAP.INDEX_URL, 'application/xml,text/xml');
      const urls = readBrightSitemap(xml);
      summary.discovered = urls.size;
      const planned = planBrightPages(urls, context);
      summary.planned = planned.length;
      logProgress('Found ' + urls.size + ' unique URLs, checking ' + planned.length + ' products', 1);

      const known = new Set(context.brightCatalog && 'skus' in context.brightCatalog ? context.brightCatalog.known : []);
      // Process the static list in order through the same paced reader.
      const list = await RequestList.open(null, planned.map(url => ({ url, uniqueKey: url })));
      let lastProgress = Date.now();
      for (;;) {
        const request = await list.fetchNextRequest();
        if (!request) break;
        const product = await readDetail(read, request.url, known.has(request.url), summary);
        if (!product) {
          summary.invalidProduct++;
          firstUnreadableUrl ??= request.url;
        } else if (previewIndex && CONFIG.FILTERING.ENABLED ? previewIndex.match(product) : productPassesFilters(product, context)) {
          // The worker saves prior observations even if a later request fails.
          console.log(JSON.stringify(product));
          summary.accepted++;
        } else {
          summary.filtered++;
        }
        await list.markRequestHandled(request);
        summary.handled++;
        if (summary.handled % 50 === 0 || summary.handled === summary.planned || Date.now() - lastProgress >= 30000) {
          lastProgress = Date.now();
          logProgress('Processed ' + summary.handled + '/' + summary.planned + ' products', 2);
        }
      }
      if (summary.handled !== summary.planned || summary.invalidProduct || !summary.accepted) {
        const unreadable = firstUnreadableUrl ? '. First unreadable product: ' + firstUnreadableUrl : '';
        throw new Error('Unprocessed pages, unreadable products or no valid prices' + unreadable);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error('Bright123 incomplete: ' + summary.handled + '/' + summary.planned +
        ' pages, ' + summary.accepted + ' prices. ' + reason);
    } finally {
      logProgress('Collection summary: ' + JSON.stringify(summary), 2);
    }
  }

  // ------------------------------------ //
  // --------- MAIN EXECUTION ----------- //
  // ------------------------------------ //

  // Process command line arguments
  const argv = yargs(hideBin(process.argv))
    .command('metadata', 'Output scraper metadata as JSON')
    .command('scrape', 'Run the scraper', (yargs: any) => {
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

  // The worker treats each stderr line as a separate script error. Report
  // a failed run once and preserve a non-zero exit status without rethrowing.
  (async () => {
    if (argv._[0] === 'metadata') {
      console.log(JSON.stringify(getMetadata()));
      return;
    }
    const raw = argv.context as string;
    if (!raw) throw new Error('Missing --context argument for scrape command');
    let context: ScriptContext;
    try {
      const json = raw.trimStart().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf-8');
      context = JSON.parse(json) as ScriptContext;
    } catch {
      throw new Error('Failed to parse Bright123 context JSON');
    }
    await scrape(context);
  })().catch(error => {
    logError(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
