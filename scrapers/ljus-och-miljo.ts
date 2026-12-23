/**
 * PriceTracker - Ljus och Miljö Product Scraper
 *
 * High-performance scraper for ljusochmiljo.se using the Crawlee framework.
 * This scraper discovers product URLs through sitemaps and extracts product data.
 *
 * STOCK TRACKING UPDATE (2025-06-27):
 * - Added stock status extraction from .product-stock-status elements
 * - Handles Swedish stock status text like "I lager", "Leverans 2-7 dagar", and "Slutsåld"
 * - Filters out non-buyable products (watchable class) to only import purchasable items
 * - Stock data is stored in temp_competitors_scraped_data for processing by database functions
 *
 * Version 1.8.1 - Validate every sitemap before processing product pages
 */

// ------------------------------------ //
// ------- CONFIGURATION SECTION ------ //
// ------------------------------------ //

const CONFIG = {
  // Site information
  SITE: {
    NAME: "Ljus och Miljö",
    BASE_URL: "https://www.ljusochmiljo.se",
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
          INDEX_URL: "https://www.ljusochmiljo.se/sitemap.xml",
          PRODUCT_URL_FILTER: "/product/", // String that identifies a product URL
        },
      }
    }
  },

  // Product data extraction settings
  PRODUCT_EXTRACTION: {
    // CSS selectors for extracting product data
    SELECTORS: {
      NAME: ".product-name",
      PRICE: ".product-price .price .amount",
      CURRENCY: null, // Default to SEK
      SKU: ".product-sku",
      BRAND: ".product-manufacturer",
      EAN: null, // Extracted from product details table
      IMAGE_URL: ".product-media .figure-content img",
      DESCRIPTION: ".product-description",
      AVAILABILITY: {
        SELECTOR: ".product-stock-status span",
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
    MAX_CONCURRENCY: 5, // Number of concurrent requests (reduced to prevent HTTP/2 GOAWAY errors)
    BATCH_SIZE: 100, // Number of products to process before writing a batch
    REQUEST_TIMEOUT: 30, // Timeout in seconds for each request
    MAX_RETRIES: 3, // Maximum number of retries for failed requests
    REQUEST_DELAY: 200, // Delay between requests in milliseconds (increased to prevent rate limiting)
    MAX_REQUESTS_PER_MINUTE: 1000, // Rate limiting (reduced to prevent HTTP/2 GOAWAY errors)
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

import { CheerioCrawler, RequestQueue, Configuration } from 'crawlee';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import * as os from 'os';
// We'll use the global Buffer and process objects
// TypeScript will recognize these in a Node.js environment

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
  raw_data?: Record<string, string | number | boolean | null> | null; // Custom fields data - specifications from product-details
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
    name: "Ljus och Miljö Crawlee Scraper",
    version: "1.8.1",
    description: "High-performance scraper for ljusochmiljo.se using Crawlee framework with optimized concurrency, batch processing, improved schema.org data extraction, dynamic sitemap discovery, strict EAN validation, and stock tracking functionality. Includes rate limiting optimizations to prevent HTTP/2 GOAWAY errors and filters out non-buyable products.",
    target_url: CONFIG.SITE.BASE_URL,
    required_libraries: ["crawlee", "fast-xml-parser", "yargs"],
    batch_size: CONFIG.PERFORMANCE.BATCH_SIZE,
    max_concurrency: CONFIG.PERFORMANCE.MAX_CONCURRENCY,
    collection_strategy: "scraping"
  };
  return metadata;
}

// ------------------------------------ //
// ----- CONFIGURATION FUNCTION ------- //
// ------------------------------------ //

function configureCrawleeStorage(): void {
  const memory = new Configuration({ persistStorage: false });
  Configuration.getGlobalConfig().set('persistStorage', false);
  Configuration.getGlobalConfig().useStorageClient(memory.getStorageClient());
}

const sitemap = CONFIG.COLLECTION_STRATEGY.SCRAPING.URL_DISCOVERY.SITEMAP;

function readLocations(xml: string, index: boolean): string[] {
  // Parse the raw XML. HTML serialization can wrap the index in <html><body>.
  // Fast XML Parser returns an object for a single child, an array for many.
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error('Invalid sitemap XML');
  }
  const doc = new XMLParser({ removeNSPrefix: true, parseTagValue: false }).parse(xml);
  const items = index ? doc.sitemapindex?.sitemap : doc.urlset?.url;
  const urls = new Set<string>();
  for (const item of Array.isArray(items) ? items : [items]) {
    const loc = item?.loc;
    if (typeof loc !== 'string' || !loc.trim()) throw new Error('Invalid sitemap location');
    const url = new URL(loc, CONFIG.SITE.BASE_URL);
    if (url.origin !== CONFIG.SITE.BASE_URL || url.username || url.password) continue;
    if (index ? /^\/sitemap-products-sv-\d+\.xml$/.test(url.pathname)
              : url.pathname.startsWith(sitemap.PRODUCT_URL_FILTER) && url.pathname.length > sitemap.PRODUCT_URL_FILTER.length) {
      url.hash = '';
      urls.add(url.href);
    }
  }
  if (!urls.size) throw new Error(index ? 'Empty product sitemap index' : 'Empty product sitemap');
  return [...urls];
}

async function fetchLocations(url: string, index: boolean): Promise<string[]> {
  for (let attempt = 1; ; attempt++) {
    let retryable = true;
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(CONFIG.PERFORMANCE.REQUEST_TIMEOUT * 1000),
        redirect: 'error',
        headers: { 'User-Agent': 'PriceTracker/1.0 (Ljustema; product sitemap)' },
      });
      if (!response.ok) {
        retryable = [500, 502, 503, 504].includes(response.status);
        throw new Error('HTTP ' + response.status);
      }
      const xml = await response.text();
      if (/<html\b/i.test(xml)) retryable = false;
      return readLocations(xml, index);
    } catch (error) {
      if (!retryable || attempt >= CONFIG.PERFORMANCE.MAX_RETRIES) {
        throw new Error('Failed to read ' + url + ' after ' + attempt + ' attempt(s): ' + String(error));
      }
      logProgress('Retrying ' + url + ' after ' + String(error), 1);
      await new Promise(resolve => setTimeout(resolve, attempt * 5000));
    }
  }
}

async function discoverProductUrls(isTestRun: boolean): Promise<string[]> {
  const sources = await fetchLocations(sitemap.INDEX_URL, true);
  logProgress('Found ' + sources.length + ' product sitemaps', 1);
  const products = new Set<string>();
  for (const source of sources) {
    for (const url of await fetchLocations(source, false)) products.add(url);
    if (isTestRun && products.size >= CONFIG.TEST_SETTINGS.TEST_MODE_LIMIT) break;
  }
  logProgress('URL discovery complete. Found ' + products.size + ' unique product URLs', 1);
  return [...products];
}

// ------------------------------------ //
// ---- CUSTOM FIELDS EXTRACTION ------ //
// ------------------------------------ //

/**
 * Extract custom fields from Ljusomiljo's product-details dl structure
 * This extracts all the product specifications from the product-details dl/dt/dd elements
 */
function extractLjusomiljoAttributeFields($: any): Record<string, string | number | boolean | null> {
  const customFields: Record<string, string | number | boolean | null> = {};

  try {
    // Look for the product-details dl element
    const productDetails = $('dl.product-details');

    if (productDetails.length === 0) {
      return customFields;
    }

    // Process dt/dd pairs
    const dtElements = productDetails.find('dt');

    dtElements.each((_index: number, dtElement: any) => {
      const $dt = $(dtElement);
      const $dd = $dt.next('dd');

      if ($dd.length > 0) {
        const title = $dt.text().trim();
        const value = $dd.text().trim();

        // Skip empty values
        if (!title || !value) {
          return;
        }

        // Skip fields we already extract as main fields or don't need
        if (title === 'Artikelnr' || title === 'Lagerstatus' || title === 'Tillverkare') {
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

// ------------------------------------ //
// ------ STOCK DATA EXTRACTION ------- //
// ------------------------------------ //

/**
 * Extract stock data from Ljusomiljo product pages
 * Handles stock status text from .product-stock-status elements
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

    // --- Extract stock status from Ljusomiljo's stock display ---
    // Look for stock information in .product-stock-status elements
    const stockStatusElement = $('.product-stock-status span, dd.product-stock-status span');
    if (stockStatusElement.length > 0) {
      const stockText = stockStatusElement.text().trim();
      if (stockText) {
        stockData.status = stockText;
        rawStockInfo.status_source = '.product-stock-status span';
        rawStockInfo.original_status = stockText;
        rawStockInfo.stock_element_classes = stockStatusElement.attr('class');
      }
    }

    // Fallback: look for other stock status indicators
    if (!stockData.status) {
      const statusSelectors = [
        'dd.product-stock-status',
        '.product-stock-status',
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
      product_stock_status: $('.product-stock-status').text().trim(),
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

// ------------------------------------ //
// ---- PRODUCT DATA EXTRACTION ------- //
// ------------------------------------ //

/**
 * Clean price text to extract numeric value
 * Optimized version with better handling of Swedish price formats
 */
function cleanPriceText(priceText: string | null | undefined): number | null {
  if (!priceText) return null;
  const raw = priceText.trim().replace(/\s*(?:kr|SEK)$/i, '').trim();
  // Accept Swedish grouping and decimal commas, or ungrouped JSON-LD.
  // Never guess a scale or concatenate several offers into a single price.
  if (!/^(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:[.,]\d{1,2})?$/.test(raw)) return null;
  const price = Number(raw.replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * Extracts product data from a page
 */
async function extractProductData($: any, url: string): Promise<ScrapedProductData | null> {
  try {
    // First check if product is buyable - skip non-buyable products (watchable)
    const productOffer = $('.product-offer');
    if (productOffer.length > 0) {
      const isWatchable = productOffer.hasClass('watchable');
      const isBuyable = productOffer.hasClass('buyable');

      if (isWatchable && !isBuyable) {
        logProgress(`Skipping non-buyable (watchable) product: ${url}`);
        return null; // Skip this product entirely
      }
    }

    // Initialize product data with defaults
    const productData: ScrapedProductData = {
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

    // Check product availability first
    const stockStatusEl = $('.product-stock-status span');
    const stockStatusText = stockStatusEl.length > 0 ? stockStatusEl.text().trim() : '';

    const statusEl = $('.product-stock-status');
    const hasDiscontinuedClass = statusEl.hasClass('product-stock-status-13');

    const mediaEl = $('.product-media');
    const mediaHasDiscontinuedClass = mediaEl.hasClass('stock-status-13');

    // Check if product is discontinued
    if (stockStatusText === 'Utgången produkt' || hasDiscontinuedClass || mediaHasDiscontinuedClass) {
      // Skip discontinued products
      return null;
    } else if (stockStatusText.toLowerCase().includes('slut i lager')) {
      productData.is_available = false;
    }

    // 1. Extract from schema.org JSON-LD first
    if (CONFIG.PRODUCT_EXTRACTION.SCHEMA_ORG.ENABLED) {
      const schemaScripts = $('script[type="application/ld+json"]');
      if (schemaScripts.length > 0) {
        schemaScripts.each((_i: number, elem: any) => {
          try {
            const scriptContent = $(elem).html();
            if (scriptContent && scriptContent.includes('Product')) {
              const schemaData = JSON.parse(scriptContent);
              const products = Array.isArray(schemaData) ? schemaData : [schemaData];

              for (const product of products) {
                if (product?.['@type'] === 'Product' && !productData.name) {
                  if (product.offers?.url && new URL(product.offers.url, url).pathname !== new URL(url).pathname) continue;
                  // Extract Product Name
                  if (productData.name === '' && product.name) {
                    productData.name = product.name.toString().trim();
                  }

                  // Extract Price & Currency
                  if (productData.competitor_price === null && product.offers && product.offers.price) {
                    productData.raw_price = product.offers.price.toString();
                    productData.competitor_price = cleanPriceText(productData.raw_price);
                    if (product.offers.priceCurrency) {
                      productData.currency_code = product.offers.priceCurrency;
                    }
                  }

                  // Extract SKU
                  if (productData.sku === null && product.sku) {
                    productData.sku = product.sku.toString();
                  }

                  // Extract Brand
                  if (productData.brand === null && product.brand && product.brand.name) {
                    productData.brand = product.brand.name.toString();
                  }

                  // Extract Image URL
                  if (productData.image_url === null && product.image) {
                    if (Array.isArray(product.image) && product.image.length > 0) {
                      productData.image_url = product.image[0].toString();
                    } else if (typeof product.image === 'string') {
                      productData.image_url = product.image;
                    }
                  }

                  // Extract EAN
                  if (productData.ean === null && product.gtin) {
                    const cleanEan = product.gtin.toString().replace(/[^0-9]/g, '');
                    if (cleanEan.length === 13) {
                      productData.ean = cleanEan;
                    }
                  }

                  // Extract Description
                  if (productData.description === null && product.description) {
                    productData.description = product.description;
                  }
                }
              }
            }
          } catch (e) {
            // Error parsing schema.org data - continue to next method
          }
        });
      }
    }

    // 2. Extract product name using CSS selectors if not found in schema
    if (productData.name === '') {
      const nameEl = $('.product-name');
      if (nameEl.length > 0) {
        // Get the text and clean up any potential duplications
        let nameText = nameEl.first().text().trim();

        // Check if the name appears to be duplicated (same text repeated)
        // First try word-based duplication detection
        const words = nameText.split(/\s+/);
        const halfLength = Math.floor(words.length / 2);

        if (words.length > 2 && halfLength > 0) {
          const firstHalf = words.slice(0, halfLength).join(' ');
          const secondHalf = words.slice(halfLength).join(' ');

          // If the two halves are identical, it's likely a duplication
          if (firstHalf === secondHalf) {
            nameText = firstHalf;
          }
        }

        // If word-based detection didn't find duplication, try character-based detection
        // This handles cases like "CEMBRA Julgran 3m GrönCEMBRA Julgran 3m Grön"
        if (nameText.length > 10) { // Only check for longer names to avoid false positives
          const halfCharLength = Math.floor(nameText.length / 2);
          const firstHalfChars = nameText.substring(0, halfCharLength);
          const secondHalfChars = nameText.substring(halfCharLength);

          // Check if the second half starts with the first half (allowing for slight variations)
          if (secondHalfChars.startsWith(firstHalfChars)) {
            nameText = firstHalfChars;
          }
          // Also check if the name is exactly duplicated character-wise
          else if (firstHalfChars === secondHalfChars) {
            nameText = firstHalfChars;
          }
        }

        productData.name = nameText;
      }
    }

    // 3. Extract using CSS selectors for any missing data

    // Extract Price if not found in schema
    if (productData.competitor_price === null) {
      const priceEl = $('.product-price .price .amount');
      if (priceEl.length === 1) {
        productData.raw_price = priceEl.text().trim();
        productData.competitor_price = cleanPriceText(productData.raw_price);
      }
    }

    // Extract SKU if not found in schema
    if (productData.sku === null) {
      const skuEl = $('.product-sku').next();
      if (skuEl.length > 0) {
        productData.sku = skuEl.text().trim();
      }
    }

    // Extract Brand if not found in schema
    if (productData.brand === null) {
      const brandEl = $('.product-manufacturer').next();
      if (brandEl.length > 0) {
        productData.brand = brandEl.text().trim();
      }
    }

    // Extract Image URL if not found in schema
    if (productData.image_url === null) {
      const imgEl = $('.product-media .figure-content img');
      if (imgEl.length > 0) {
        productData.image_url = imgEl.attr('src') || imgEl.attr('data-large-size') || null;
      }
    }

    // Extract EAN if not found in schema
    if (productData.ean === null) {
      try {
        const specRows = $('.product-details tr');
        specRows.each((_i: number, elem: any) => {
          const labelText = $(elem).find('th').text().trim().toLowerCase();
          const valueText = $(elem).find('td').text().trim();
          if (labelText.includes('ean') || labelText.includes('gtin') || labelText.includes('barcode')) {
            const cleanEan = valueText.replace(/[^0-9]/g, '');
            if (cleanEan.length === 13) {
              productData.ean = cleanEan;
              return false; // Break loop
            }
          }
        });
      } catch(e) {
        // Continue if EAN extraction fails
      }
    }

    // Extract Description if not found in schema
    if (productData.description === null) {
      const descEl = $('.product-description');
      if (descEl.length > 0) {
        productData.description = descEl.text().trim();
      }
    }

    // Extract custom fields from product-details dl structure (specifications)
    const customFields = extractLjusomiljoAttributeFields($);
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

      logProgress(`Extracted stock data for ${url}: status="${stockData.status}"`);
    }

    if (!productData.name || !productData.competitor_price || productData.currency_code !== 'SEK' ||
        (!productData.ean && !(productData.sku?.trim() && productData.brand?.trim()))) {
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
function productPassesFilters(product: ScrapedProductData, context: ScriptContext): boolean {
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

  try {
    // Collect product URLs via scraping
    logProgress('Starting product URL collection via scraping', 1);
    let productUrls = await discoverProductUrls(isTestRun || isValidation);

    // Limit URLs for test/validation runs
    if (isValidation) {
      productUrls = productUrls.slice(0, CONFIG.TEST_SETTINGS.VALIDATION_MODE_LIMIT);
      logProgress(`Validation run - processing ${CONFIG.TEST_SETTINGS.VALIDATION_MODE_LIMIT} products`);
    } else if (isTestRun) {
      productUrls = productUrls.slice(0, CONFIG.TEST_SETTINGS.TEST_MODE_LIMIT);
      logProgress(`Test run - processing ${CONFIG.TEST_SETTINGS.TEST_MODE_LIMIT} products`);
    }

    // Abort if no URLs found
    if (productUrls.length === 0) {
      throw new Error('No product URLs found');
    }

    // PHASE 2: Extract product data using optimized Crawlee implementation
    logProgress(`Phase 2: Starting optimized product data extraction for ${productUrls.length} URLs`, 2);

    // Calculate optimal concurrency based on system resources
    const optimalConcurrency = Math.min(
      Math.max(2, os.cpus().length * 2), // 2 concurrent requests per CPU core, minimum 2
      CONFIG.PERFORMANCE.MAX_CONCURRENCY // But never exceed the configured maximum
    );

    logProgress(`Using dynamic concurrency: ${optimalConcurrency} concurrent requests for product extraction`, 2);

    // Initialize a request queue for product extraction
    const requestQueue = await RequestQueue.open();

    // Track progress
    let processedCount = 0;
    let batchCount = 0;
    const totalUrls = productUrls.length;
    const batchSize = CONFIG.PERFORMANCE.BATCH_SIZE;

    let failedRequests = 0;

    // Add all product URLs to the queue
    for (const url of productUrls) {
      await requestQueue.addRequest({
        url,
        userData: { label: 'PRODUCT' }
      });
    }

    // Set up progress reporting
    const progressInterval = setInterval(() => {
      logProgress(`Phase 2: Processing products: ${processedCount}/${totalUrls} (Batch: ${batchCount})`, 2);
    }, 5000);

    // Configure crawler for product page scraping with optimized settings
    const crawler = new CheerioCrawler({
      requestQueue,
      maxConcurrency: optimalConcurrency,
      requestHandlerTimeoutSecs: CONFIG.PERFORMANCE.REQUEST_TIMEOUT,
      maxRequestRetries: CONFIG.PERFORMANCE.MAX_RETRIES,

      // Use session pool for better rate limiting
      useSessionPool: true,
      sessionPoolOptions: {
        maxPoolSize: 20,
        sessionOptions: {
          maxUsageCount: 50,
        },
      },

      // Implement rate limiting
      maxRequestsPerMinute: CONFIG.PERFORMANCE.MAX_REQUESTS_PER_MINUTE,

      // Optimize memory usage
      additionalMimeTypes: ['application/ld+json'],

      // Main request handler
      requestHandler: async ({ request, $, log }) => {
        const { url } = request;

        log.info(`Processing product page: ${url}`);

        try {
          // Extract product data
          const productData = await extractProductData($, url);

          if (productData) {
            // Apply filtering
            if (productPassesFilters(productData, context)) {
              // Send observations immediately so worker receipt matches the page fetch.
              console.log(JSON.stringify(productData));
              processedCount++;
              batchCount = Math.ceil(processedCount / batchSize);

              // Report progress every 10 products
              if (processedCount % 10 === 0) {
                logProgress(`Processed ${processedCount}/${totalUrls} products`, 2);
              }
            }
          } else {
            log.info(`Failed to extract product data from ${url}`);
          }
        } catch (error) {
          logError(`Error processing product ${url}`, error);
        }
      },

      // Handle failed requests
      failedRequestHandler: async ({ request }, error) => {
        failedRequests++;
        logError('Failed product page: ' + request.url, error);
      }
    });

    try {
      // Start the crawler
      await crawler.run();
    } finally {
      // Clear the progress interval
      clearInterval(progressInterval);
    }
    if (!processedCount) throw new Error('No valid product prices collected');
    if (failedRequests) throw new Error('Incomplete collection: ' + failedRequests + ' failed requests');

    logProgress(`Crawler finished. Processed ${processedCount} products in ${batchCount} batches.`, 2);

  } catch (error) {
    logError("Error in web scraping", error);
    throw error;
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

// Main execution function
(async () => {
  if (argv._[0] === 'metadata') {
    try {
      console.log(JSON.stringify(getMetadata()));
    } catch (e) {
      logError('Error generating metadata', e);
      throw e; // Let the outer catch handle this
    }
  } else if (argv._[0] === 'scrape') {
    if (!argv.context) {
      throw new Error('Missing --context argument for scrape command');
    }

    try {
      let contextData: ScriptContext;
      const contextString = argv.context as string;

      // First try to decode as Base64 (for TypeScript worker)
      try {
        const jsonContext = Buffer.from(contextString, 'base64').toString('utf-8');
        contextData = JSON.parse(jsonContext) as ScriptContext;
      } catch (_decodeError) {
        // If Base64 decoding fails, try parsing directly as JSON (for validation)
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
      throw e; // Let the outer catch handle this
    }
  }
})().catch(e => {
  logError('Unhandled top-level error', e);
  throw e; // This will cause the process to exit with a non-zero code
});
