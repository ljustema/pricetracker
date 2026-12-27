/** Stockholms Ljusbutik. The worker supplies fresh catalog data on every run. */
import * as cheerio from 'cheerio';
import { XMLParser } from 'fast-xml-parser';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

const BASE = 'https://www.ljusbutik.se';
const PRODUCT = /^https:\/\/www\.ljusbutik\.se\/sv\/articles\/\d+\.\d+\.\d+\/[a-zA-Z0-9_-]+$/;
const SITEMAP = /^https:\/\/www\.ljusbutik\.se\/sv\/sitemap-articles-\d+\.xml$/;
const REQUEST_GAP = 6000;
const MAX_WAIT = 180000;
const MIN_COVERAGE = 0.9;
const PAGE_BUDGET = 38;
const CONFIG = {
  FILTERING: { ENABLED: false, BY_BRAND: { ENABLED: false }, BY_OWN_PRODUCTS: { ENABLED: false } }
};

interface Catalog {
  pacing?: PaceState;
  blockedUntil?: string | null;
  version: number;
  urlChecks: boolean;
  brands: Array<{id: string; name: string; aliases: string[]}>;
  ownProducts: Array<{id: string; brandId: string; sku: string | null; ean: string | null}>;
  known: Array<{url: string; productId: string; checkedAt: string | null; verifiedAt: string | null}>;
  seen: Array<{url: string; verifiedAt: string | null}>;
}

function getMetadata() {
  return {
    name: 'Stockholms Ljusbutik Product Scraper', version: '2.1.1',
    description: 'Refresh previously matched products first, then rotate discovery across the sitemap',
    target_url: BASE, required_libraries: ['cheerio','fast-xml-parser','yargs'],
    batch_size: 1, max_concurrency: 1, collection_strategy: 'scraping', catalog_plan: 'ljusbutik_v1', adaptive_pacing: true,
  };
}

function logProgress(message: string, phase?: number): void {
  console.error('PROGRESS: ' + (phase ? 'Phase ' + phase + ': ' : '') + message);
}
function logError(message: string, error?: unknown): void {
  const detail = error instanceof Error ? error.message : String(error || '');
  console.error('ERROR: ' + [message, detail].filter(Boolean).join(' - ').replace(/[\r\n]+/g, ' '));
}

class StopRun extends Error {}
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function retryDelay(value: string | null, now: number): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const when = Date.parse(value);
  return Number.isFinite(when) ? Math.max(0, when - now) : 0;
}

// A single queue for the index, product sitemaps and detail pages. No parallel
// requests, no rotating sessions. A long Retry-After ends the entire run.
function transport(request = fetch, wait = sleep, now = Date.now,
    onPressure: (status: number, after: number, exhausted: boolean) => void = () => {},
    gap = REQUEST_GAP) {
  let first = true;
  return async (url: string): Promise<string> => {
    if (!PRODUCT.test(url) && !SITEMAP.test(url) && url !== BASE + '/sitemap.xml' && url !== BRAND_MAP && !isListing(url)) {
      throw new StopRun('Unexpected sitemap or product host/path');
    }
    let delay = first ? 0 : gap;
    first = false;
    for (let attempt = 0; ; attempt++) {
      if (delay) await wait(delay);
      let status = 0, after = 0, reason = 'network failure';
      try {
        const response = await request(url, {
          redirect: 'manual', signal: AbortSignal.timeout(25000),
          headers: { 'User-Agent': 'PriceTracker/2.0 (+https://www.ljustema.se/)', Accept: (PRODUCT.test(url) || isListing(url)) ? 'text/html' : 'application/xml,text/xml' },
        });
        if (response.status === 200) {
          const content = await response.text();
          if (/<title>[^<]*(?:just a moment|access denied|captcha)/i.test(content)) {
            onPressure(403, 0, true);
            throw new StopRun('Access denied at ' + url);
          }
          return content;
        }
        status = response.status;
        after = retryDelay(response.headers.get('retry-after'), now());
        reason = 'HTTP ' + status;
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        if (error instanceof StopRun) throw error;
        reason = error instanceof Error ? error.message : 'network failure';
      }
      if (!status || [401,403,408,429].includes(status) || status >= 500 || after) {
        gap = Math.max(gap, 2 * REQUEST_GAP);
        onPressure(status, after, attempt >= 2);
      }
      const detail = reason + ' at ' + url;
      if (status === 403 || status === 401 || after > MAX_WAIT) {
        throw new StopRun(detail + (after > MAX_WAIT ? ' (long Retry-After)' : ''));
      }
      if (status && status !== 408 && status !== 429 && status < 500) throw new Error(detail);
      if (attempt >= 2) {
        if (status === 429 || after > 0) throw new StopRun(detail + ' after retries');
        throw new Error(detail + ' after retries');
      }
      delay = Math.max(gap, after, (status === 429 ? 60000 : 10000) * 2 ** attempt);
      logProgress(detail + '. Waiting ' + Math.ceil(delay / 1000) + 's before retry ' + (attempt + 1));
    }
  };
}

async function sitemapProducts(read: (url: string) => Promise<string>): Promise<string[]> {
  const parser = new XMLParser({processEntities: false, parseTagValue: false});
  type Link = { loc?: unknown };
  const locations = (nodes: Link | Link[] | undefined) => (Array.isArray(nodes) ? nodes : [nodes])
    .map(node => node?.loc).filter((loc): loc is string => typeof loc === 'string');
  const index = parser.parse(await read(BASE + '/sitemap.xml'));
  const files = new Set(locations(index?.sitemapindex?.sitemap).filter(url => SITEMAP.test(url)));
  if (!files.size || files.size > 30) throw new Error('Invalid product sitemap index');
  const urls = new Set<string>();
  for (const file of files) {
    const doc = parser.parse(await read(file));
    const links = locations(doc?.urlset?.url).filter(url => PRODUCT.test(url));
    if (!links.length) throw new Error('Missing product links in ' + file);
    for (const link of links) urls.add(link);
  }
  return [...urls];
}

interface ScriptContext {
  ljusbutikCatalog?: Catalog;
  activeBrandNames?: string[];
  filterByActiveBrands?: boolean;
  ownProductEans?: string[];
  ownProductSkuBrands?: { sku: string; brand: string }[];
  scrapeOnlyOwnProducts?: boolean;
  isTestRun?: boolean;
  isValidation?: boolean;
  run_id?: string;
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
  raw_data: Record<string, unknown> | null;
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
  variant_info?: string | null; // Added for variant tracking
  stock_quantity?: number | null; // Stock quantity for temp_competitors_scraped_data
  stock_status?: string | null; // Stock status for temp_competitors_scraped_data
  availability_date?: Date | null; // Availability date for temp_competitors_scraped_data
  raw_stock_data?: Record<string, unknown> | null; // Raw stock data for debugging
  stock_data?: StockData | null; // New structured stock data to match worker expectations
  raw_data?: Record<string, string | number | boolean | null> | null; // Custom fields data - specifications from attributes table
}

function extractLjusbutikAttributeFields($: ReturnType<typeof cheerio.load>): Record<string, string | number | boolean | null> {
  const customFields: Record<string, string | number | boolean | null> = {};

  try {
    // Look for the attributes table
    const attributeTable = $('table.attributes');

    if (attributeTable.length === 0) {
      return customFields;
    }

    const rows = attributeTable.find('tr');

    rows.each((_index, row) => {
      const $row = $(row);
      const cells = $row.find('td');

      if (cells.length === 2) {
        // Extract title text but exclude popup content and info icons
        const titleCell = $(cells[0]);

        // Clone the cell and remove popup elements and info icons
        const titleCellClone = titleCell.clone();
        titleCellClone.find('a.lightbox, .fa, div[style*="display:none"], div[id*="_popup"]').remove();

        const title = titleCellClone.text().trim();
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
        const key = title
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

function extractStockData($: ReturnType<typeof cheerio.load>, url: string): StockData | null {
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
    const rawStockInfo: Record<string, unknown> = {};

    // --- Extract stock status from Ljusbutik's stock display ---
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
      stock_elements: $('.stock, .inventory, .availability').map((_, el) => $(el).text().trim()).get(),
      delivery_info: $('.delivery-info, .shipping-info').text().trim()
    };

    // Only set raw_data if we found any stock information
    if (Object.keys(rawStockInfo).length > 0) {
      stockData.raw_data = rawStockInfo;
    }

    // Log what we found for debugging
    if (stockData.status !== null) {
      logProgress(`Extracted stock data for ${url}: status="${stockData.status}"`);
    }

    return stockData;
  } catch (error) {
    logError(`Error extracting stock data from ${url}`, error);
    return null;
  }
}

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
  if (!CONFIG.FILTERING.ENABLED) {
    return true;
  }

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

  if (CONFIG.FILTERING.BY_OWN_PRODUCTS.ENABLED && context.scrapeOnlyOwnProducts) {
    const eanMatch = product.ean &&
                     context.ownProductEans &&
                     context.ownProductEans.includes(product.ean);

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

  return true;
}

const brandKey = (name: string) => name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');
const skuKey = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '');
function catalogIndex(plan: Catalog) {
  const brands = new Map<string, Set<string>>();
  const eans = new Map<string, Set<string>>();
  const skus = new Map<string, Set<string>>();
  const expected = new Map<string, Set<string>>();
  const own = new Map(plan.ownProducts.map(p => [p.id, p]));
  const add = (map: Map<string, Set<string>>, key: string, value: string) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key)!.add(value);
  };
  for (const brand of plan.brands) {
    for (const name of [brand.name, ...brand.aliases]) add(brands, brandKey(name), brand.id);
  }
  for (const item of plan.ownProducts) {
    if (item.ean) add(eans, item.ean.trim(), item.id);
    const sku = skuKey(item.sku || '');
    if (sku) add(skus, item.brandId + ':' + sku, item.id);
  }
  for (const entry of plan.known) {
    if (!PRODUCT.test(entry.url) || !own.has(entry.productId)) throw new Error('Invalid known catalog entry');
    add(expected, entry.url, entry.productId);
  }
  function match(row: ScrapedProductData): string | null {
    const brand = brands.get(brandKey(row.brand || ''));
    const brandId = brand?.size === 1 ? [...brand][0] : null;
    const codes = brandId ? skus.get(brandId + ':' + skuKey(row.sku || '')) : undefined;
    const exact = row.ean ? eans.get(row.ean) : undefined;
    // Never invent an EAN or SKU based on a previously observed URL.
    const candidates = exact || codes;
    if (candidates?.size !== 1) return null;
    const id = [...candidates][0];
    const product = own.get(id)!;
    if (row.ean && product.ean && product.ean.trim() !== row.ean) return null;
    if (brandId && brandId !== product.brandId) return null;
    if (codes && !codes.has(id)) return null;
    const wanted = expected.get(row.competitor_url);
    if (wanted && !wanted.has(id)) return null;
    return id;
  }
  return {match, expected, brands, skus};
}

function discoveryQueue(links: string[], plan: Catalog, index: ReturnType<typeof catalogIndex>, limit: number) {
  const seen = new Map(plan.seen.map(row => [row.url, row.verifiedAt || '']));
  const prefixes = [...index.brands.keys()].filter(key => key.length >= 3).sort((a,b) => b.length-a.length);
  const candidates = [...new Set(links)].filter(url => PRODUCT.test(url) && !index.expected.has(url))
    .map(url => {
      const slug = url.slice(url.lastIndexOf('/') + 1);
      const key = brandKey(slug);
      const prefix = prefixes.find(name => key.startsWith(name));
      const ids = prefix ? index.brands.get(prefix) : undefined;
      const brand = ids?.size === 1 ? [...ids][0] : null;
      // Slug hints only affect ordering. Only the detail page can verify a price.
      const parts = slug.toLowerCase().split(/[-_]+/);
      const skuHint = brand && parts.some((part,i) =>
        [part, part + (parts[i+1] || '')].some(code => code.length >= 5 && /\d/.test(code) && index.skus.has(brand + ':' + code)));
      return {url, last: seen.get(url) || '', relevant: !!brand, rank: skuHint ? 0 : 1};
    });
  // Unseen offers first, with room for articles without a recognized brand
  // prefix. Once exhausted, return to the oldest checked pages.
  candidates.sort((a,b) => a.last.localeCompare(b.last) || a.rank-b.rank || a.url.localeCompare(b.url));
  const preferred = candidates.filter(x => !x.last && x.relevant);
  const other = candidates.filter(x => !x.last && !x.relevant);
  const result = preferred.splice(0, limit - Math.floor(limit / 10));
  result.push(...other.slice(0, limit - result.length));
  result.push(...preferred.slice(0, limit - result.length));
  if (result.length < limit) result.push(...candidates.filter(x => x.last).slice(0, limit - result.length));
  return result.map(x => x.url);
}

// Select exactly one offer from the main product. The site's variant controls
// are navigational and do not establish another variant's price or identifiers.
function parseOffer(html: string, url: string, onVariantGroup?: () => void): ScrapedProductData | null {
  const dom = cheerio.load(html);
  const block = dom('[itemtype$="/Product"]');
  if (block.length !== 1) throw new Error('Missing or ambiguous Product block');
  const $ = cheerio.load(dom.html(block));
  const name = $('h1').first().text().trim();
  if (!name) throw new Error('Product name missing');
  if (/slutsåld|utgått/i.test($('.stockInfo .stock, .stock-info, .availability-info').text())) return null;
  const offer = $('.priceWrap > [itemprop="offers"]');
  const price = offer.find('[itemprop="price"]');
  const value = price.attr('content')?.trim() || '';
  const currency = offer.find('[itemprop="priceCurrency"]');
  const canonical = offer.find('[itemprop="url"]');
  if (offer.length !== 1 || price.length !== 1 || !/^\d+(?:\.\d{1,2})?$/.test(value) ||
      !Number.isFinite(Number(value)) || Number(value) <= 0 ||
      currency.length !== 1 || currency.attr('content') !== 'SEK' ||
      canonical.length > 1 || (canonical.length === 1 && canonical.attr('content') !== url)) {
    throw new Error('Missing or ambiguous price, currency or variant URL');
  }
  function attribute(label: string): string | null {
    const values = new Set<string>();
    $('tr').each((_, tr) => {
      const cells = $(tr).children('td');
      if (cells.length !== 2 || cells.first().text().trim().replace(/:$/, '') !== label) return;
      const text = cells.eq(1).text().trim();
      if (text && text !== '-') values.add(text);
    });
    if (values.size > 1) throw new Error('Conflicting ' + label);
    return [...values][0] || null;
  }
  const sku = attribute('Leverantörens artikelnummer');
  const ean = attribute('EAN-kod')?.replace(/\s/g, '') || null;
  const brand = attribute('Varumärke');
  if (/\bfrån\b/i.test(offer.text())) {
    // A real group page is a checked URL, never a price observation. Only
    // accept the explicit unselected state, not an arbitrary parsing failure.
    const options = $('select.matrixtype');
    const selected = options.find('option[selected]');
    const choices = options.find('option[value]').toArray()
      .map(node => $(node).attr('value')?.trim()).filter(v => v && v !== '0');
    if (!ean && !sku && brand && canonical.length === 1 && /^från\s+\d/i.test(price.text().trim()) &&
        options.length === 1 && selected.length === 1 && selected.attr('value') === '0' &&
        /^Välj\s/i.test(selected.text().trim()) && new Set(choices).size >= 2 &&
        /Välj\s+variant\s+för\s+att\s+se\s+lagerstatus/i.test($('.stockInfo').text())) {
      onVariantGroup?.();
      return null;
    }
    throw new Error('Unconfirmed starting price or variant selection');
  }
  if (ean && !/^\d{8,13}$/.test(ean)) return null;
  const image = $('img[itemprop="image"], .product-image img').first().attr('src');
  const stock = extractStockData($, url);
  return {
    name, competitor_price: Number(value), currency_code: 'SEK', competitor_url: url,
    sku, ean, brand,
    image_url: image ? new URL(image, BASE).href : null,
    is_available: !/slut i lager|ej i lager|tillfälligt slut/i.test(stock?.status || ''),
    stock_quantity: stock?.quantity, stock_status: stock?.status, stock_data: stock,
    availability_date: stock?.availability_date, raw_stock_data: stock?.raw_data,
    raw_data: extractLjusbutikAttributeFields($), raw_price: price.text().trim()
  };
}

// Listing IDs can differ from the supplier's SKU. Only a detail page can
// establish identity and price. Return URLs in document order, nothing else.
function listingHints(html: string, index: ReturnType<typeof catalogIndex>): string[] {
  const $ = cheerio.load(html);
  const hints = new Map<string, string | null>();
  $('.itemInfo').each((_, node) => {
    const card = $(node);
    const title = card.find('.title a[data-artid][href]');
    const trademark = card.find('.trademark');
    if (title.length !== 1 || trademark.length !== 1) return;
    const href = title.attr('href') || '';
    const url = href.startsWith('/sv/articles/') ? BASE + href : href;
    if (!PRODUCT.test(url)) return;
    const brands = index.brands.get(brandKey(trademark.text()));
    const sku = skuKey(title.attr('data-artid') || '');
    if (brands?.size !== 1 || !sku) return;
    const ids = index.skus.get([...brands][0] + ':' + sku);
    if (ids?.size !== 1) return;
    const id = [...ids][0];
    const expected = index.expected.get(url);
    if (expected && !expected.has(id)) return;
    // Two different matches for one URL may denote different variants.
    if (hints.has(url) && hints.get(url) !== id) hints.set(url, null);
    else hints.set(url, id);
  });
  return [...hints.keys()].filter(url => hints.get(url) !== null);
}

function isBrandPage(url: string): boolean {
  return /^https:\/\/www\.ljusbutik\.se\/sv\/trademarks\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(url);
}

function brandPages(xml: string, index: ReturnType<typeof catalogIndex>): string[] {
  const parser = new XMLParser({processEntities: false, parseTagValue: false});
  const nodes = parser.parse(xml)?.urlset?.url;
  const pages = new Set<string>();
  for (const node of Array.isArray(nodes) ? nodes : [nodes]) {
    const url = node?.loc;
    if (typeof url !== 'string' || !isBrandPage(url)) continue;
    const slug = url.slice(url.lastIndexOf('/') + 1);
    if (index.brands.get(brandKey(slug))?.size === 1) pages.add(url);
  }
  return [...pages];
}

const HOUR = 3600000;
const DAY = 24 * HOUR;
const DAILY_LEVELS = [50, 100, 200, 300, 400];
const BRAND_MAP = BASE + '/sv/sitemap-trademarks.xml';
interface PaceState {
  version: 1;
  target?: number;
  cleanSince?: number;
  cleanRuns?: number;
  slowUntil?: number;
  usage?: Array<{at: number; count: number}>;
  hints?: string[];
  brands?: string[];
  brandCursor?: number;
  nextPages?: Record<string, string>;
  fallback?: string[];
  sitemapSize?: number;
  cachedAt?: number;
}

function pacingPlan(state: PaceState, now: number) {
  if (state?.version !== 1 || !DAILY_LEVELS.includes(state.target ?? 100)) throw new Error('Invalid Ljusbutik pacing state');
  const usage = (state.usage || []).filter(r => r.at > now - DAY);
  const recent = usage.reduce((n,r) => n + r.count, 0);
  let target = state.target ?? 100;
  let cleanSince = state.cleanSince ?? now, cleanRuns = state.cleanRuns ?? 0;
  if (cleanRuns >= 18 && now - cleanSince >= DAY && target < 400) {
    target = DAILY_LEVELS[DAILY_LEVELS.indexOf(target) + 1];
    cleanSince = now;
    cleanRuns = 0;
  }
  const slots = Math.max(0, Math.min(Math.ceil(target / 20), target - recent));
  return {usage, target, cleanRuns, cleanSince, slots};
}

function isListing(url: string) {
  const match = url.match(/^([^?]+)(?:\?page=([1-9]\d{0,3}))?$/);
  return !!match && isBrandPage(match[1]);
}
function nextListing(html: string, url: string): string | undefined {
  const href = cheerio.load(html)('link[rel="next"][href]').first().attr('href');
  if (!href) return;
  const expected = url.split('?')[0] + '?page=' + (Number(new URL(url).searchParams.get('page') || 1) + 1);
  if (isListing(expected) && new URL(href, url).href === expected) return expected;
}

async function scrape(context: ScriptContext, input?: (url: string) => Promise<string>,
    emit = (row: unknown) => console.log(JSON.stringify(row)), clock = Date.now) {
  const plan = context.ljusbutikCatalog;
  const preview = context.isTestRun || context.isValidation;
  if (plan?.version !== 1 || !plan.urlChecks || !plan.ownProducts?.length || !plan.brands?.length ||
      !Array.isArray(plan.known) || !Array.isArray(plan.seen) || !plan.pacing) {
    throw new Error('Complete Ljusbutik catalog required');
  }
  const now = clock();
  if (plan.blockedUntil && !(Date.parse(plan.blockedUntil) <= now)) throw new Error('Ljusbutik cooldown is still active');
  const state = plan.pacing;
  const index = catalogIndex(plan);
  const pace = pacingPlan(state, now);
  const {usage} = pace;
  let {target, cleanRuns, cleanSince} = pace;
  const budget = preview ? 5 : PAGE_BUDGET;
  const oldest = [...index.expected.keys()];
  const overdue = plan.known.filter(x => !x.verifiedAt || Date.parse(x.verifiedAt) < now - 36 * HOUR).length;
  // Split routine refreshes over about 20 runs. Give older prices extra
  // capacity before the 72h cutoff, while reserving a few discovery slots.
  const refresh = Math.max(Math.ceil(oldest.length / 20), overdue);
  const known = oldest.slice(0, preview ? budget : Math.min(budget - Math.min(4, pace.slots), refresh));
  const newLimit = Math.min(pace.slots, budget - known.length);
  const emitted = new Set<string>();
  const summary = {
    status: 'running', target, knownTotal: oldest.length, knownPlanned: known.length, knownMatched: 0,
    sitemap: state.sitemapSize || 0, discoveryPlanned: 0, discoveryMatched: 0, discoveryAttempted: 0,
    checked: 0, failed: 0, planned: known.length, prices: 0, variantGroups: 0, cardHints: 0, hintVisits: 0,
    pressure: 0, brand: '', retries: 0
  };
  let slowUntil = state.slowUntil || 0, blocked = 0;
  let problem = '', stage = 'known products', consecutiveErrors = 0;
  const checks: string[] = [];
  const seen = new Set(plan.seen.map(row => row.url));
  const hints = new Set((state.hints || []).filter(url => PRODUCT.test(url) && !seen.has(url) && !index.expected.has(url)));
  function checkpoint() {
    if (preview) return;
    const at = clock();
    const progress = {
      ...state, target, cleanRuns, cleanSince, slowUntil, report: {...summary},
      hints: [...hints].slice(0, 2000),
      usage: summary.discoveryAttempted ? [...usage, {at, count: summary.discoveryAttempted}] : usage
    };
    emit({type: 'ljusbutik_checkpoint', progress, blockedUntil: blocked ? new Date(blocked).toISOString() : null});
  }
  function pressure(status: number, after: number, exhausted: boolean) {
    const at = clock();
    if (!summary.pressure) target = status === 429 || status === 403 || status === 401
      ? 50 : DAILY_LEVELS[Math.max(0, DAILY_LEVELS.indexOf(target) - 1)];
    summary.pressure++;
    cleanRuns = 0;
    cleanSince = at;
    slowUntil = at + DAY;
    const denied = status === 401 || status === 403;
    if (denied || status === 429 || after > MAX_WAIT || exhausted) {
      // A server-directed pause survives both the job and a worker restart.
      const pause = Math.max(denied ? DAY : status === 429 ? 6 * HOUR : 2 * HOUR, after);
      blocked = Math.max(blocked, Math.min(253402300799000, at + pause));
      checkpoint();
    }
    if (blocked) throw new StopRun('HTTP ' + status + ', paused until ' + new Date(blocked).toISOString());
    summary.retries++;
  }
  const read = input || transport(fetch, sleep, clock, pressure, slowUntil > now ? REQUEST_GAP * 2 : REQUEST_GAP);
  function collectHints(html: string) {
    for (const url of listingHints(html, index)) {
      if (hints.size >= 2000) break;
      if (index.expected.has(url) || seen.has(url) || hints.has(url)) continue;
      hints.add(url);
      summary.cardHints++;
    }
  }
  function flush() {
    if (checks.length && !preview) emit({type: 'ljusbutik_url_checks', urls: checks.splice(0)});
  }
  async function visit(url: string, priority: boolean) {
    if (!priority) summary.discoveryAttempted++;
    try {
      const html = await read(url);
      const row = parseOffer(html, url, () => {
        summary.variantGroups++;
        logProgress('Checked variant group without a price at ' + url, 2);
      });
      const id = row && productPassesFilters(row, context) ? index.match(row) : null;
      if (id && row && !emitted.has(id)) {
        emit(row);
        emitted.add(id);
        summary.prices++;
        if (priority) summary.knownMatched++;
        else summary.discoveryMatched++;
      } else if (priority) {
        logProgress('No verified price for known product at ' + url);
      }
      checks.push(url);
      if (checks.length >= 5) flush();
      seen.add(url);
      hints.delete(url);
      collectHints(html);
      summary.checked++;
      consecutiveErrors = 0;
    } catch (error) {
      summary.failed++;
      const detail = error instanceof Error ? error.message : String(error);
      const failure = detail.includes(url) ? detail : detail + ' at ' + url;
      logProgress('Page failed: ' + failure);
      if (error instanceof StopRun || ++consecutiveErrors >= 3) throw new StopRun(failure);
    }
    logProgress('Processed ' + (summary.checked + summary.failed) + '/' + summary.planned + ' products', 2);
  }

  try {
    logProgress('Verifying ' + known.length + ' prior offers, up to ' + newLimit +
      ' discoveries. Rolling 24h target ' + target + ', minimum gap ' + (slowUntil > now ? 12 : 6) + 's', 1);
    for (const url of known) await visit(url, true);
    flush();
    if (newLimit && !blocked) {
      stage = 'sitemap';
      // Read the large sitemaps once per day, not at every hourly refresh.
      if (!state.cachedAt || state.cachedAt <= now - DAY || !state.fallback?.length || !state.brands?.length) {
        const links = await sitemapProducts(read);
        summary.sitemap = state.sitemapSize = links.length;
        state.fallback = discoveryQueue(links, plan, index, 600);
        state.brands = brandPages(await read(BRAND_MAP), index);
        if (!state.brands.length) throw new Error('No matching brands in trademark sitemap');
        state.cachedAt = now;
      }
      stage = 'brand listing';
      const cursor = (state.brandCursor || 0) % state.brands.length;
      const brand = state.brands[cursor];
      if (!isBrandPage(brand)) throw new StopRun('Invalid brand page');
      const pages = state.nextPages ||= {};
      const candidate = pages[brand] || brand;
      const page = isListing(candidate) && candidate.split('?')[0] === brand ? candidate : brand;
      summary.brand = page;
      const listing = await read(page);
      collectHints(listing);
      const next = nextListing(listing, page);
      if (next) pages[brand] = next;
      else delete pages[brand];
      state.brandCursor = (cursor + 1) % state.brands.length;

      stage = 'discovery';
      // Reserve a small share for EAN-only matches outside the title/SKU hints.
      const candidates = state.fallback.filter(url => PRODUCT.test(url) && !seen.has(url) && !index.expected.has(url));
      const priority = [...hints].slice(0, newLimit - Math.floor(newLimit / 10));
      const discovery = [...new Set([...priority, ...candidates, ...hints])].slice(0,newLimit);
      summary.discoveryPlanned = discovery.length;
      summary.planned += discovery.length;
      logProgress('Brand listing ' + page + ' and related cards. ' + hints.size + ' candidates, ' +
        discovery.length + ' new pages planned', 2);
      for (const url of discovery) {
        if (blocked) break;
        if (hints.has(url)) summary.hintVisits++;
        await visit(url, false);
      }
      // A broken link must not hold the next run at the front of the queue.
      for (const url of discovery) if (hints.delete(url) && !seen.has(url)) hints.add(url);
      state.fallback = candidates.filter(url => !discovery.includes(url));
    }
  } catch (error) {
    problem = stage + ': ' + (error instanceof Error ? error.message : String(error));
  }
  flush();
  if (!problem && blocked) problem = 'Server pressure, further requests deferred until ' + new Date(blocked).toISOString();
  const incomplete = problem || !summary.checked || summary.checked < MIN_COVERAGE * summary.planned ||
    summary.knownMatched < MIN_COVERAGE * summary.knownPlanned;
  summary.status = incomplete ? 'failed' : 'completed';
  if (incomplete || summary.failed || summary.pressure) {
    cleanSince = clock();
    cleanRuns = 0;
  } else {
    cleanRuns++;
  }
  checkpoint();
  logProgress('LJUSBUTIK_COVERAGE ' + JSON.stringify(summary));
  if (incomplete) {
    throw new Error('Ljusbutik incomplete: ' + summary.knownMatched + '/' + known.length +
      ' known prices, ' + summary.checked + '/' + summary.planned + ' planned pages checked' +
      (problem ? '. ' + problem : '. Minimum 90% coverage and one checked page required.'));
  }
  return summary;
}

async function main() {
  const argv = yargs(hideBin(process.argv))
    .command('metadata', 'Print metadata')
    .command('scrape', 'Run scraper', command =>
      command.option('context', {type: 'string', demandOption: true}))
    .demandCommand(1).strict().parseSync();
  if (argv._[0] === 'metadata') {
    console.log(JSON.stringify(getMetadata()));
    return;
  }
  const raw = argv.context as string;
  const json = raw.trimStart().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  await scrape(JSON.parse(json));
}

if (require.main === module) {
  main().catch(error => {
    logError('Stockholms Ljusbutik', error);
    process.exitCode = 1;
  });
}
