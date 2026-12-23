export type View =
  | 'sales'
  | 'brands'
  | 'sales-detail'
  | 'price-ranges'
  | 'current-stock'
  | 'brand-products'
  | 'availability'
  | 'turnover';
export type Row = Record<string, number | string | null>;
export type Format = 'number' | 'money' | 'percent' | 'text' | 'date';
export type Column = [string, string, Format?];
export type Chart = {
  title: string;
  type: 'bar' | 'donut';
  data: { name: string; value: number }[];
  format?: Format;
};
export type Report = {
  data: Row[];
  summary: Row;
  columns: Column[];
  cards: Column[];
  charts: Chart[];
  total: number;
  page: number;
  pageSize: number;
  sort: string;
  direction: string;
  period: { startDate: string; endDate: string; days: number };
};

const product: Column[] = [
  ['product_name', 'Product', 'text'],
  ['sku', 'SKU', 'text'],
  ['brand', 'Brand', 'text'],
];
const competitor: Column = ['competitor_name', 'Competitor', 'text'];
const revenue: Column[] = [
  ['total_revenue', 'Est. value', 'money'],
  ['revenue_percentage', 'Value share', 'percent'],
];
const sold: Column[] = [
  ['total_sold', 'Est. units'],
  ['priced_units', 'Priced units'],
  ...revenue,
  ['avg_daily_sales', 'Units / day'],
  ['avg_daily_revenue', 'Value / day', 'money'],
];
const inventory: Column[] = [
  ...product,
  competitor,
  ['availability', 'Status', 'text'],
  ['current_stock', 'Quantity'],
  ['current_price', 'Verified price', 'money'],
  ['inventory_value', 'Stock value', 'money'],
  ['last_updated', 'Last change', 'date'],
];
const columns: Record<View, Column[]> = {
  sales: [...product, ...sold, ['last_sale_date', 'Last decline', 'date']],
  brands: [
    ['brand', 'Brand', 'text'],
    ['products_tracked', 'Products'],
    ...sold,
    ['avg_sales_per_product', 'Units / product'],
  ],
  'sales-detail': [...product, competitor, ...sold, ['last_sale_date', 'Last decline', 'date']],
  'price-ranges': [
    ['price_range', 'Price range (SEK)', 'text'],
    ['unique_products', 'Products'],
    ['total_units_sold', 'Est. units'],
    ...revenue,
    ['avg_price_in_range', 'Avg. price', 'money'],
  ],
  'current-stock': inventory,
  'brand-products': inventory,
  availability: [
    ['brand', 'Brand', 'text'],
    ['total_products', 'Listings'],
    ['in_stock_products', 'In stock'],
    ['out_of_stock_products', 'Out of stock'],
    ['preorder_products', 'Lead time / upcoming'],
    ['unknown_products', 'Unknown'],
    ['in_stock_percentage', 'In stock %', 'percent'],
    ['out_of_stock_percentage', 'Out of stock %', 'percent'],
  ],
  turnover: [
    ...product,
    competitor,
    ['stock_status', 'Status', 'text'],
    ['current_stock', 'End quantity'],
    ['avg_stock_level', 'Avg. quantity'],
    ['total_sales', 'Est. units'],
    ['stock_turnover_ratio', 'Turnover'],
    ['velocity_category', 'Velocity', 'text'],
    ['days_since_last_sale', 'Days since decline'],
  ],
};
const defaultSort: Record<View, string> = {
  sales: 'total_sold',
  brands: 'total_revenue',
  'sales-detail': 'total_sold',
  'price-ranges': 'price_range',
  'current-stock': 'current_stock',
  'brand-products': 'product_name',
  availability: 'in_stock_percentage',
  turnover: 'stock_turnover_ratio',
};
const rangeLabels = [
  'No price',
  '≤ 500',
  '> 500–1,000',
  '> 1,000–1,500',
  '> 1,500–2,000',
  '> 2,000–3,000',
  '> 3,000',
];
const sum = (rows: Row[], key: string) => rows.reduce((total, row) => total + Number(row[key] ?? 0), 0);
const amount = (rows: Row[], key: string) =>
  rows.some((row) => row[key] != null) ? Math.round(sum(rows, key) * 100) / 100 : null;
const average = (rows: Row[], key: string) => {
  const count = rows.filter((row) => row[key] != null).length;
  return count ? sum(rows, key) / count : null;
};
const distinctProducts = (rows: Row[]) => new Set(rows.map((row) => row.product_id)).size;
const group = (rows: Row[], key: string) => {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const name = String(row[key]);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(row);
  }
  return Array.from(groups.entries());
};
const percentage = (part: number, total: number) => (total > 0 ? (100 * part) / total : null);
const collator = new Intl.Collator('sv-SE', { numeric: true });
function compare(key: string, asc: boolean) {
  return (a: Row, b: Row) => {
    const x = a[key],
      y = b[key];
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    const cmp =
      typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x), String(y));
    return asc ? cmp : -cmp;
  };
}
function top(rows: Row[], label: string, key: string, title: string, format?: Format): Chart {
  const best = rows
    .filter((row) => row[key] != null && Number(row[key]) > 0)
    .sort(compare(key, false))
    .slice(0, 10);
  return {
    title,
    type: 'bar',
    format,
    data: best.map((row) => ({
      name: String(row[label]) + (row.competitor_name ? ' · ' + row.competitor_name : ''),
      value: Number(row[key]),
    })),
  };
}
function distribution(title: string, counts: Record<string, number>): Chart {
  return {
    title,
    type: 'donut',
    data: Object.entries(counts)
      .filter(([, n]) => n > 0)
      .map(([name, value]) => ({ name, value })),
  };
}
export function report(
  view: View,
  source: Row[],
  period: Report['period'],
  params: URLSearchParams,
  exporting = false,
): Report {
  const summary: Row = {};
  let cards: Column[] = [];
  let charts: Chart[] = [];
  const days = period.days;
  let rows = source;
  if (['sales', 'brands', 'sales-detail', 'price-ranges'].includes(view)) {
    const totalSales = sum(source, 'total_sold'),
      totalRevenue = amount(source, 'total_revenue'),
      priced = sum(source, 'priced_units');
    Object.assign(summary, {
      totalProducts: distinctProducts(source),
      totalSales,
      totalRevenue,
      pricedUnits: priced,
      avgDailySales: totalSales / days,
      avgDailyRevenue: totalRevenue == null ? null : totalRevenue / days,
    });
    cards = [
      ['totalProducts', 'Products'],
      ['totalSales', 'Est. units'],
      ['totalRevenue', 'Est. value', 'money'],
      ['avgDailySales', 'Units / day'],
      ['avgDailyRevenue', 'Value / day', 'money'],
    ];
    let label = 'product_name',
      units = 'total_sold';
    if (view === 'brands') {
      rows = group(source, 'brand').map(([brand, items]) => ({
        brand,
        products_tracked: items.length,
        total_sold: sum(items, 'total_sold'),
        priced_units: sum(items, 'priced_units'),
        total_revenue: amount(items, 'total_revenue'),
        avg_sales_per_product: sum(items, 'total_sold') / items.length,
      }));
      label = 'brand';
      const best = rows.filter((row) => row.total_revenue != null).sort(compare('total_revenue', false))[0];
      Object.assign(summary, {
        totalBrands: rows.length,
        topBrand: best?.brand ?? null,
        topBrandRevenue: best?.total_revenue ?? null,
      });
      cards = [['totalBrands', 'Brands'], ...cards.slice(0, 3), ['topBrand', 'Top brand by value', 'text']];
    }
    if (view === 'price-ranges') {
      rows = group(source, 'bucket').map(([bucket, items]) => {
        const revenue = amount(items, 'total_revenue'),
          qty = sum(items, 'total_sold');
        return {
          price_range: rangeLabels[Number(bucket)],
          bucket: Number(bucket),
          unique_products: distinctProducts(items),
          total_units_sold: qty,
          total_revenue: revenue,
          avg_price_in_range: revenue == null ? null : revenue / qty,
        };
      });
      label = 'price_range';
      units = 'total_units_sold';
      Object.assign(summary, {
        totalRanges: rows.filter((row) => row.bucket !== 0).length,
        totalUnits: totalSales,
        avgPriceOverall: priced && totalRevenue != null ? totalRevenue / priced : null,
        mostPopularRange:
          rows.filter((row) => row.bucket).sort(compare(units, false))[0]?.price_range ?? null,
        highestRevenueRange:
          rows.filter((row) => row.bucket).sort(compare('total_revenue', false))[0]?.price_range ?? null,
      });
      cards = [
        ['totalRanges', 'Price ranges'],
        ['avgPriceOverall', 'Weighted price', 'money'],
        ['mostPopularRange', 'Most units', 'text'],
        ['highestRevenueRange', 'Highest value', 'text'],
      ];
    }
    rows = rows.map((row) => ({
      ...row,
      avg_daily_sales: Number(row[units]) / days,
      avg_daily_revenue: row.total_revenue == null ? null : Number(row.total_revenue) / days,
      revenue_percentage:
        row.total_revenue == null ? null : percentage(Number(row.total_revenue), totalRevenue ?? 0),
    }));
    charts = [
      top(rows, label, units, 'Estimated units'),
      top(rows, label, 'total_revenue', 'Estimated value', 'money'),
    ];
  } else if (view === 'turnover') {
    rows = source.map((row) => ({
      ...row,
      velocity_category: !row.total_sales
        ? 'No measured decline'
        : Number(row.total_sales) / days > 10
          ? 'Fast Mover'
          : Number(row.total_sales) / days > 3
            ? 'Medium Mover'
            : 'Slow Mover',
    }));
    const count = (label: string) => rows.filter((row) => row.velocity_category === label).length;
    const dead = rows.filter((row) => row.stock_status === 'Dead Stock');
    Object.assign(summary, {
      totalProducts: rows.length,
      avgTurnoverRatio: average(rows, 'stock_turnover_ratio'),
      deadStockCount: dead.length,
      deadStockPercentage: percentage(dead.length, rows.length),
      fastMovers: count('Fast Mover'),
      mediumMovers: count('Medium Mover'),
      slowMovers: count('Slow Mover'),
    });
    cards = [
      ['avgTurnoverRatio', 'Avg. turnover'],
      ['deadStockCount', 'Dead stock'],
      ['fastMovers', 'Fast movers'],
      ['mediumMovers', 'Medium movers'],
      ['slowMovers', 'Slow movers'],
    ];
    charts = [
      top(rows, 'product_name', 'stock_turnover_ratio', 'Top turnover'),
      distribution(
        'Velocity',
        Object.fromEntries(group(rows, 'velocity_category').map(([name, items]) => [name, items.length])),
      ),
    ];
    if (params.get('stock_status') === 'dead') rows = dead;
  } else {
    const byBrand = view === 'availability';
    const count = (field: string, status: string) =>
      byBrand ? sum(rows, field) : rows.filter((row) => row.availability === status).length;
    const total = byBrand ? sum(rows, 'total_products') : rows.length,
      inside = count('in_stock_products', 'In stock'),
      outside = count('out_of_stock_products', 'Out of stock'),
      preorder = count('preorder_products', 'Pre-order'),
      unknown = count('unknown_products', 'Unknown');
    Object.assign(summary, {
      totalProducts: total,
      productsInStock: inside,
      productsOutOfStock: outside,
      inStockProducts: inside,
      outOfStockProducts: outside,
      preorderProducts: preorder,
      unknownProducts: unknown,
      inStockPercentage: percentage(inside, total),
      outOfStockPercentage: percentage(outside, total),
    });
    cards = [
      ['totalProducts', 'Listings'],
      ['productsInStock', 'In stock'],
      ['productsOutOfStock', 'Out of stock'],
      ['preorderProducts', 'Lead time / upcoming'],
      ['unknownProducts', 'Unknown'],
    ];
    if (byBrand) {
      rows = rows.map((row) => ({
        ...row,
        in_stock_percentage: percentage(Number(row.in_stock_products), Number(row.total_products)),
        out_of_stock_percentage: percentage(Number(row.out_of_stock_products), Number(row.total_products)),
      }));
      Object.assign(summary, {
        totalBrands: rows.length,
        overallInStockPercentage: summary.inStockPercentage,
        overallOutOfStockPercentage: summary.outOfStockPercentage,
      });
      cards.push(['inStockPercentage', 'Availability', 'percent']);
    } else {
      rows = rows.map((row) => ({
        ...row,
        inventory_value:
          row.current_stock == null || row.current_price == null
            ? null
            : Number(row.current_stock) * Number(row.current_price),
      }));
      const value = amount(rows, 'inventory_value');
      Object.assign(summary, {
        avgStockLevel: average(rows, 'current_stock'),
        totalInventoryValue: value,
        totalStockValue: value,
        valuedListings: rows.filter((row) => row.inventory_value != null).length,
      });
      cards.push(['totalInventoryValue', 'Known stock value', 'money']);
    }
    charts = [
      byBrand
        ? top(rows, 'brand', 'in_stock_percentage', 'In stock by brand', 'percent')
        : top(rows, 'product_name', 'current_stock', 'Highest measured stock'),
      distribution('Availability', {
        'In stock': inside,
        'Out of stock': outside,
        'Lead time / upcoming': preorder,
        Unknown: unknown,
      }),
    ];
    const filter = params.get('stock_status');
    if (!byBrand && filter && filter !== 'all')
      rows = rows.filter((row) => String(row.availability).toLowerCase().replace(' ', '_') === filter);
  }

  // The SQL category combines back orders, stated delivery lead times and future launches.
  // Keep the API filter key stable while presenting the broader label in tables and CSV.
  if (['current-stock', 'brand-products', 'turnover'].includes(view)) {
    rows = rows.map((item) => {
      if (item.availability !== 'Pre-order' && item.stock_status !== 'Pre-order') return item;
      const row = { ...item };
      if (row.availability === 'Pre-order') row.availability = 'Lead time / upcoming';
      if (row.stock_status === 'Pre-order') row.stock_status = 'Lead time / upcoming';
      return row;
    });
  }

  const sort = columns[view].some(([key]) => key === params.get('sort'))
    ? params.get('sort')!
    : defaultSort[view];
  const direction =
    params.get('direction') ?? (['brand', 'product_name', 'price_range'].includes(sort) ? 'asc' : 'desc');
  const cmp = compare(sort === 'price_range' ? 'bucket' : sort, direction === 'asc');
  rows.sort(
    (a, b) =>
      cmp(a, b) ||
      String(a.product_id ?? a.brand).localeCompare(String(b.product_id ?? b.brand)) ||
      String(a.competitor_id).localeCompare(String(b.competitor_id)),
  );
  const pageSize = 50,
    total = rows.length;
  const page = Math.min(Number(params.get('page') || 1), Math.max(1, Math.ceil(total / pageSize)));
  return {
    data: exporting ? rows : rows.slice((page - 1) * pageSize, page * pageSize),
    columns: columns[view],
    cards,
    charts,
    summary,
    total,
    page,
    pageSize,
    sort,
    direction,
    period,
  };
}

export function asCsv(result: Report) {
  const cell = (value: Row[string]) => {
    if (value == null) return '';
    if (typeof value === 'number') return String(Math.round(value * 10000) / 10000);
    const escaped = /^[\s\u0000-\u001f]*[=+@-]/.test(value) ? "'" + value : value;
    return '"' + escaped.replace(/"/g, '""') + '"';
  };
  return (
    '\uFEFF' +
    [
      result.columns.map(([, label]) => cell(label)).join(','),
      ...result.data.map((row) => result.columns.map(([key]) => cell(row[key])).join(',')),
    ].join('\r\n') +
    '\r\n'
  );
}
