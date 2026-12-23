type Query = Pick<URLSearchParams, 'get' | 'getAll'>;

function selections(query: Query, key: string) {
  return [...new Set(query.getAll(key).flatMap(value => value.split(',')).filter(Boolean))];
}

export function readProductFilters(query: Query, brands: { id: string; name: string }[]) {
  // Insights links use brand names, while the products RPC expects a brand ID.
  const brand = query.get('brand') || '';
  const brandId = brands.find(item => item.id === brand)?.id
    ?? brands.find(item => item.name.toLowerCase() === brand.toLowerCase())?.id;
  const pageSize = Number(query.get('itemsPerPage'));
  return {
    brand: brandId || brand,
    category: query.get('category') || '',
    competitor: selections(query, 'competitor'),
    supplier: selections(query, 'supplier'),
    search: query.get('search') || '',
    inactive: query.get('inactive') === 'true',
    has_price: query.get('has_price') === 'true',
    not_our_products: query.get('not_our_products') === 'true',
    price_lower_than_competitors: query.get('price_lower_than_competitors') === 'true',
    price_higher_than_competitors: query.get('price_higher_than_competitors') === 'true',
    in_stock_only: query.get('in_stock_only') === 'true',
    our_products_with_competitor_prices: query.get('our_products_with_competitor_prices') === 'true',
    our_products_with_supplier_prices: query.get('our_products_with_supplier_prices') === 'true',
    sortBy: query.get('sort') || 'created_at',
    sortOrder: query.get('sortOrder') === 'asc' ? 'asc' as const : 'desc' as const,
    itemsPerPage: [16, 32, 64].includes(pageSize) ? pageSize : 16,
  };
}

export type ComplexFiltersState = ReturnType<typeof readProductFilters>;

export function updateProductFilters(query: string, changes: Partial<ComplexFiltersState>) {
  const params = new URLSearchParams(query);
  for (const [field, value] of Object.entries(changes)) {
    const key = field === 'sortBy' ? 'sort' : field;
    const serialized = Array.isArray(value) ? value.join(',') : value;
    if (!serialized || (key === 'itemsPerPage' && value === 16)) {
      params.delete(key);
    } else {
      params.set(key, String(serialized));
    }
    if (key !== 'sort' && key !== 'sortOrder') params.delete('page');
  }
  return params.toString();
}

// Use exactly the same selections for the grid and the manual CSV export.
export function productRequest(filters: ComplexFiltersState) {
  const { brand, category, search, competitor, supplier, inactive, itemsPerPage, ...rest } = filters;
  return {
    ...rest,
    brand: brand || undefined,
    category: category || undefined,
    search: search || undefined,
    sourceId: competitor.length ? competitor : undefined,
    supplierId: supplier.length ? supplier : undefined,
    isActive: inactive ? false : undefined,
    pageSize: itemsPerPage,
  };
}

export function exportRequest(filters: ComplexFiltersState) {
  const { pageSize: _pageSize, has_price, not_our_products, ...rest } = productRequest(filters);
  return { ...rest, hasPrice: has_price, notOurProducts: not_our_products };
}
