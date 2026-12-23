import { XMLParser, XMLValidator } from 'fast-xml-parser';

type XmlItem = Record<string, unknown>;

function isLjustemaGoogleFeed(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const source = new URL(url);
  return ['https:', 'http:'].includes(source.protocol)
    && ['ljustema.se', 'www.ljustema.se'].includes(source.hostname)
    && /^\/gmerchantcenter[a-f0-9]{32}\.sv\.se\.SEK\.shop1\.xml$/.test(source.pathname);
}

// Compare the local calendar day and hour separately. The UTC offset can
// change between midnight and the 03:00 Stockholm generation on DST Sundays.
function isTodaysLjustemaFeed(lastModified: string | null, now: number): boolean {
  if (!lastModified) return false;
  const modified = Date.parse(lastModified);
  if (!Number.isFinite(modified) || modified > now || new Date(modified).toUTCString() !== lastModified) {
    return false;
  }
  const timeZone = 'Europe/Stockholm';
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone });
  const hour = new Intl.DateTimeFormat('sv-SE', { timeZone, hour: '2-digit', hourCycle: 'h23' });
  return date.format(modified) === date.format(now) && Number(hour.format(modified)) >= 3;
}

// Previews and credentials checks may inspect an older file. Only a full
// sync replaces the catalog and must prove today's generation before staging.
export async function fetchGoogleFeed(url: string, { fullSync = false } = {}): Promise<string> {
  const checkDate = fullSync && isLjustemaGoogleFeed(url);
  let response: Response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(120_000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Safari/537.36',
      },
    });
  } catch (error) {
    // Network errors may echo a credential-bearing URL, including after a redirect.
    throw new Error(error instanceof Error && error.name === 'TimeoutError'
      ? 'Failed to fetch XML feed: timeout' : 'Failed to fetch XML feed: connection error');
  }
  if (!response.ok) throw new Error(`Failed to fetch XML feed: HTTP ${response.status}`);
  if (checkDate && !isTodaysLjustemaFeed(response.headers.get('last-modified'), Date.now())) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Ljustema Google Feed requires a valid Last-Modified from today, 03:00 Europe/Stockholm or later, and not in the future');
  }
  try {
    return await response.text();
  } catch {
    throw new Error('Failed to read XML feed');
  }
}

// Never extract a substring of a malformed amount, e.g. "-10" or "1 299,50".
export function parseFeedAmount(value: string) {
  const match = /^([\d.,\s]+?)\s*([a-z]{3}|kr)?$/i.exec(value.trim());
  if (!match) throw new Error('Invalid price format');
  const currency = match[2]?.toUpperCase();
  let amount = match[1].replace(/\s/g, ' ');
  if (/^\d{1,3}(?:,\d{3})+\.\d+$/.test(amount)) amount = amount.replace(/,/g, '');
  if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(amount)) amount = amount.replace(/\./g, '');
  if (/^\d{1,3}(?: \d{3})+(?:[.,]\d+)?$/.test(amount)) amount = amount.replace(/ /g, '');
  if (!/^\d+(?:[.,]\d+)?$/.test(amount) || /^\d{1,3},\d{3}$/.test(amount)) {
    throw new Error('Invalid or ambiguous price format');
  }
  const price = Number(amount.replace(',', '.'));
  if (!Number.isFinite(price) || price >= 100_000_000) throw new Error('Price outside supported range');
  return { price, currency: currency === 'KR' ? 'SEK' : currency || null };
}

function field(item: XmlItem, key: string): string | null {
  const node = item[key];
  if (node == null) return null;
  const text = typeof node === 'object' && '#text' in node ? node['#text'] : node;
  if (typeof text !== 'string') throw new Error(`Invalid or repeated field ${key}`);
  return text.trim() || null;
}

function readProduct(item: XmlItem, now: number, expectedCurrency?: string) {
  const name = field(item, 'title') || field(item, 'g:title');
  if (!name) throw new Error('Missing product title');
  const regular = field(item, 'g:price');
  const sale = field(item, 'g:sale_price');
  const period = field(item, 'g:sale_price_effective_date');
  const cost = field(item, 'g:cost_of_goods_sold');
  let onSale = Boolean(sale);
  if (sale && period) {
    const dates = period.split('/').map(date => Date.parse(date.trim()));
    if (dates.length !== 2 || !dates.every(Number.isFinite) || dates[0] >= dates[1]) {
      throw new Error('Invalid sale price period');
    }
    onSale = now >= dates[0] && now < dates[1];
  }
  const regularPrice = regular ? parseFeedAmount(regular) : null;
  const retail = onSale && sale ? parseFeedAmount(sale) : regularPrice;
  const wholesale = cost ? parseFeedAmount(cost) : null;
  if (!retail || retail.price <= 0) throw new Error('Missing or non-positive retail price');
  const currency = retail.currency || regularPrice?.currency || expectedCurrency || null;
  for (const code of [expectedCurrency, regularPrice?.currency, wholesale?.currency]) {
    if (code && currency && code !== currency) throw new Error(`Currency mismatch: ${code} / ${currency}`);
  }
  const gtin = field(item, 'g:gtin');
  // Treat placeholder GTINs as missing, so unrelated SKUs do not all dedupe to "-".
  const ean = gtin && !/^(-+|0+|n\/a)$/i.test(gtin) ? gtin : null;
  const link = item.link && typeof item.link === 'object' && '_href' in item.link
    ? field(item.link as XmlItem, '_href') : field(item, 'link');
  return {
    name,
    our_url: link || field(item, 'g:link'),
    image_url: field(item, 'g:image_link'),
    our_retail_price: retail.price,
    our_wholesale_price: wholesale?.price ?? null,
    ean,
    brand: field(item, 'g:brand'),
    sku: field(item, 'g:mpn'),
    currency_code: currency,
    raw_data: item,
  };
}

export type FeedProduct = ReturnType<typeof readProduct>;

// Validate the entire snapshot before any insert can fire a price-update trigger.
// The XML parser on its own still returns products from truncated responses.
export function parseGoogleFeed(xml: string, expectedCurrency?: string): FeedProduct[] {
  if (/<!DOCTYPE\s/i.test(xml)) throw new Error('Unsupported Google Feed DOCTYPE');
  const validation = XMLValidator.validate(xml);
  if (validation !== true) {
    throw new Error(`Invalid Google Feed XML (${validation.err.code}, line ${validation.err.line})`);
  }
  const parsed = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '_',
    // GTIN, supplier reference and shop ID are identifiers, never numbers.
    parseTagValue: false,
    parseAttributeValue: false,
    htmlEntities: false,
  }).parse(xml);
  const items = parsed.rss?.channel?.item ?? parsed.feed?.entry ?? parsed.channel?.item;
  if (!items) throw new Error('No product items found in XML feed');
  const now = Date.now();
  const products: FeedProduct[] = [];
  let currency = expectedCurrency?.toUpperCase();
  for (const item of Array.isArray(items) ? items : [items]) {
    try {
      const product = readProduct(item, now, currency);
      currency ||= product.currency_code ?? undefined;
      products.push(product);
    } catch (error) {
      throw new Error(`Invalid Google Feed item ${products.length + 1}: ${error instanceof Error ? error.message : 'invalid product'}`);
    }
  }
  return products;
}
