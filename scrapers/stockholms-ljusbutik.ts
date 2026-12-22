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
const DISCOVERY_BUDGET = 20;
const CONFIG = {
  FILTERING: { ENABLED: false, BY_BRAND: { ENABLED: false }, BY_OWN_PRODUCTS: { ENABLED: false } }
};

interface Catalog {
  version: number;
  urlChecks: boolean;
  brands: Array<{id: string; name: string; aliases: string[]}>;
  ownProducts: Array<{id: string; brandId: string; sku: string | null; ean: string | null}>;
  known: Array<{url: string; productId: string; checkedAt: string | null; verifiedAt: string | null}>;
  seen: Array<{url: string; verifiedAt: string | null}>;
}

function getMetadata() {
  return {
    name: 'Stockholms Ljusbutik Product Scraper', version: '2.0.0',
    description: 'Refresh previously matched products first, then rotate discovery across the sitemap',
    target_url: BASE, required_libraries: ['cheerio','fast-xml-parser','yargs'],
    batch_size: 1, max_concurrency: 1, collection_strategy: 'scraping', catalog_plan: 'ljusbutik_v1',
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
function transport(request = fetch, wait = sleep, now = Date.now) {
  let first = true;
  return async (url: string): Promise<string> => {
    if (!PRODUCT.test(url) && !SITEMAP.test(url) && url !== BASE + '/sitemap.xml') {
      throw new StopRun('Unexpected sitemap or product host/path');
    }
    let delay = first ? 0 : REQUEST_GAP;
    first = false;
    for (let attempt = 0; ; attempt++) {
      if (delay) await wait(delay);
      let status = 0, after = 0, reason = 'network failure';
      try {
        const response = await request(url, {
          redirect: 'manual', signal: AbortSignal.timeout(25000),
          headers: { 'User-Agent': 'PriceTracker/2.0 (+https://www.ljustema.se/)', Accept: PRODUCT.test(url) ? 'text/html' : 'application/xml,text/xml' },
        });
        if (response.status === 200) return await response.text();
        status = response.status;
        after = retryDelay(response.headers.get('retry-after'), now());
        reason = 'HTTP ' + status;
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        reason = error instanceof Error ? error.message : 'network failure';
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
      delay = Math.max(after, (status === 429 ? 60000 : 10000) * 2 ** attempt);
      logProgress(detail + '. Waiting ' + Math.ceil(delay / 1000) + 's before retry ' + (attempt + 1));
    }
  };
}

async function sitemapProducts(read: (url: string) => Promise<string>): Promise<string[]> {
  const parser = new XMLParser({processEntities: false, parseTagValue: false});
  const locations = (nodes: any) => (Array.isArray(nodes) ? nodes : [nodes])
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
  variant_info?: string | null; // Added for variant tracking
  stock_quantity?: number | null; // Stock quantity for temp_competitors_scraped_data
  stock_status?: string | null; // Stock status for temp_competitors_scraped_data
  availability_date?: Date | null; // Availability date for temp_competitors_scraped_data
  raw_stock_data?: Record<string, any> | null; // Raw stock data for debugging
  stock_data?: StockData | null; // New structured stock data to match worker expectations
  raw_data?: Record<string, string | number | boolean | null> | null; // Custom fields data - specifications from attributes table
}

function extractLjusbutikAttributeFields($: any): Record<string, string | number | boolean | null> {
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
      stock_elements: $('.stock, .inventory, .availability').map((_: number, el: any) => $(el).text().trim()).get(),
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
function parseOffer(html: string, url: string): ScrapedProductData | null {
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
  const currency = offer.find('[itemprop="priceCurrency"]').attr('content');
  const canonical = offer.find('[itemprop="url"]').attr('content');
  if (offer.length !== 1 || price.length !== 1 || !/^\d+(?:\.\d{1,2})?$/.test(value) ||
      !Number.isFinite(Number(value)) || Number(value) <= 0 || currency !== 'SEK' ||
      (canonical && canonical !== url) || /\bfrån\b/i.test(offer.text())) {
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
  const ean = attribute('EAN-kod')?.replace(/\s/g, '') || null;
  if (ean && !/^\d{8,13}$/.test(ean)) return null;
  const image = $('img[itemprop="image"], .product-image img').first().attr('src');
  const stock = extractStockData($, url);
  return {
    name, competitor_price: Number(value), currency_code: 'SEK', competitor_url: url,
    sku: attribute('Leverantörens artikelnummer'), ean, brand: attribute('Varumärke'),
    image_url: image ? new URL(image, BASE).href : null,
    is_available: !/slut i lager|ej i lager|tillfälligt slut/i.test(stock?.status || ''),
    stock_quantity: stock?.quantity, stock_status: stock?.status, stock_data: stock,
    availability_date: stock?.availability_date, raw_stock_data: stock?.raw_data,
    raw_data: extractLjusbutikAttributeFields($), raw_price: price.text().trim()
  };
}

async function scrape(context: ScriptContext, read = transport(), emit = (row: unknown) => console.log(JSON.stringify(row))) {
  const plan = context.ljusbutikCatalog;
  const preview = context.isTestRun || context.isValidation;
  if (plan?.version !== 1 || !plan.urlChecks || !plan.ownProducts?.length || !plan.brands?.length ||
      !Array.isArray(plan.known) || !Array.isArray(plan.seen)) {
    throw new Error('Complete Ljusbutik catalog required');
  }
  const index = catalogIndex(plan);
  // The catalog RPC orders known URLs by the oldest check/verification first.
  // Reserve discovery space as the number of matches grows.
  const budget = preview ? 5 : PAGE_BUDGET;
  const known = [...index.expected.keys()].slice(0, preview ? budget : budget - 4);
  const newLimit = Math.min(DISCOVERY_BUDGET, budget - known.length);
  const emitted = new Set<string>();
  const summary = {
    knownTotal: index.expected.size, knownPlanned: known.length, knownMatched: 0,
    sitemap: 0, discoveryPlanned: 0, discoveryMatched: 0, checked: 0, failed: 0,
    planned: known.length, prices: 0
  };
  let consecutiveErrors = 0;
  let stage = 'known products';
  const checks: string[] = [];
  const flush = () => {
    if (checks.length && !preview) emit({type: 'ljusbutik_url_checks', urls: checks.splice(0)});
  };
  async function visit(url: string, priority: boolean) {
    try {
      const html = await read(url);
      if (/<title>[^<]*(?:just a moment|access denied|captcha)/i.test(html)) throw new StopRun('Access denied at ' + url);
      const row = parseOffer(html, url);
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
      summary.checked++;
      consecutiveErrors = 0;
    } catch (error) {
      summary.failed++;
      const detail = error instanceof Error ? error.message : String(error);
      if (error instanceof StopRun || ++consecutiveErrors >= 3) throw new StopRun(detail);
      logProgress('Page failed: ' + detail);
    }
    logProgress('Processed ' + (summary.checked + summary.failed) + '/' + summary.planned + ' products', 2);
  }

  let problem = '';
  try {
    logProgress('Refreshing ' + known.length + ' known products first; sequential requests', 1);
    for (const url of known) await visit(url, true);
    flush();
    if (newLimit) {
      stage = 'sitemap';
      const links = await sitemapProducts(read);
      summary.sitemap = links.length;
      const discovery = discoveryQueue(links, plan, index, newLimit);
      summary.discoveryPlanned = discovery.length;
      summary.planned += discovery.length;
      logProgress('Sitemap lists ' + links.length + ' articles. Checking ' + discovery.length + ' discovery pages', 2);
      stage = 'discovery';
      for (const url of discovery) await visit(url, false);
    }
  } catch (error) {
    problem = stage + ': ' + (error instanceof Error ? error.message : String(error));
  } finally {
    flush();
    logProgress('LJUSBUTIK_COVERAGE ' + JSON.stringify(summary));
  }
  if (problem || !summary.prices || summary.checked < MIN_COVERAGE * summary.planned ||
      summary.knownMatched < MIN_COVERAGE * summary.knownPlanned) {
    throw new Error('Ljusbutik incomplete: ' + summary.knownMatched + '/' + known.length +
      ' known prices, ' + summary.checked + '/' + summary.planned + ' planned pages checked' +
      (problem ? '. ' + problem : '. Minimum 90% coverage and one verified price required.'));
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
