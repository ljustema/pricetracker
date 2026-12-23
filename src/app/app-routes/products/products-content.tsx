"use client";

import { useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import type { Competitor } from '@/lib/services/competitor-service';
import type { StockChange } from '@/lib/services/product-service';
import { useCurrencyFormatter } from '@/hooks/useCurrencyFormatter';
import { productRequest, type ComplexFiltersState } from './product-filters';
import type { ListedProduct } from '@/components/products/competitor-price';
import ProductCard from '@/components/products/product-card';
import ProductsTable from '@/components/products/products-table';
import ProductsFilter from './products-filter';
import ViewToggle from './view-toggle';
import Pagination from '@/components/ui/pagination';
import PaginationSizeSelector from '@/components/ui/pagination-size-selector';

interface ProductsContentProps {
  complexFilters: ComplexFiltersState;
  initialCompetitors: Competitor[];
  initialBrands: { id: string; name: string }[];
  initialSuppliers: { id: string; name: string }[];
  onComplexFilterChange: (newFilters: Partial<ComplexFiltersState>) => void;
}

interface ProductResults {
  products: ListedProduct[];
  totalCount: number;
  stock?: Map<string, StockChange[]>;
}

export default function ProductsContent({
  complexFilters,
  initialCompetitors: competitors,
  initialBrands: brands,
  initialSuppliers: suppliers,
  onComplexFilterChange,
}: ProductsContentProps) {
  const params = useSearchParams();
  const rawPage = Number(params.get('page'));
  const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const { itemsPerPage } = complexFilters;
  const payload = JSON.stringify({ ...productRequest(complexFilters), page });
  const refresh = params.get('refresh');
  const { formatPrice, isLoading: loadingCurrency } = useCurrencyFormatter();
  const [results, setResults] = useState<ProductResults | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let retryTimer: ReturnType<typeof setTimeout>;
    setResults(null);
    setError('');

    const post = (url: string, body: string) => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      cache: 'no-store',
      signal,
    });

    async function fetchStock(products: ListedProduct[]) {
      // Stock requires extra DB calls. Do not block prices while it loads.
      try {
        const productIds = products.map(product => product.id);
        const response = await post('/api/products/stock/batch', JSON.stringify({ productIds }));
        if (!response.ok) throw new Error(response.statusText);
        const changes: StockChange[] = await response.json();
        if (signal.aborted) return;
        const stock = new Map<string, StockChange[]>();
        for (const change of changes) {
          const values = stock.get(change.product_id) || [];
          values.push(change);
          stock.set(change.product_id, values);
        }
        setResults(current => current && { ...current, stock });
      } catch (reason) {
        if (!signal.aborted) console.error('Error fetching stock data:', reason);
      }
    }

    async function fetchProducts(attempt = 0) {
      try {
        const response = await post('/api/products', payload);
        const result = await response.json().catch(() => null);
        if (signal.aborted) return;
        if (!response.ok) {
          if (attempt < 3 && (result?.retryable || [503, 504].includes(response.status))) {
            retryTimer = setTimeout(() => fetchProducts(attempt + 1), 1000 * 2 ** attempt);
            return;
          }
          throw new Error(result?.error || 'Failed to load products.');
        }
        if (!Array.isArray(result?.data)) throw new Error('Invalid list of products.');
        const products: ListedProduct[] = result.data;
        const totalCount = Number(result.totalCount);
        if (!products.length && page > 1) {
          // A bookmark or a deletion may leave the current page outside the result set.
          const url = new URL(window.location.href);
          url.searchParams.delete('page');
          window.history.replaceState(null, '', url);
          return;
        }
        setResults({ products, totalCount });
        if (products.length) void fetchStock(products);
      } catch (reason) {
        if (!signal.aborted) setError(reason instanceof Error ? reason.message : 'Failed to load products.');
      }
    }

    void fetchProducts();
    return () => {
      controller.abort();
      clearTimeout(retryTimer);
    };
  }, [payload, page, refresh, reload]);

  const { products = [], totalCount = 0, stock } = results || {};
  const start = products.length ? (page - 1) * itemsPerPage + 1 : 0;
  const end = products.length ? start + products.length - 1 : 0;

  return (
    <>
      <div className="mb-6">
        <div className="mb-4 flex items-center justify-between">
          <p role="status" className="text-sm text-gray-500">
            {results ? `Showing ${start} to ${end} of ${totalCount} results` : !error && 'Loading products...'}
          </p>
          <div className="flex items-center space-x-4">
            <PaginationSizeSelector
              currentSize={itemsPerPage}
              onSizeChange={size => onComplexFilterChange({ itemsPerPage: size })}
            />
            <ViewToggle />
          </div>
        </div>
        <ProductsFilter
          brands={brands}
          competitors={competitors}
          suppliers={suppliers}
          currentFilters={complexFilters}
          onComplexFilterChange={onComplexFilterChange}
        />
      </div>
      {error && (
        <div role="alert" className="mb-6 rounded-lg p-4 bg-red-50 text-red-800">
          <p>{error}</p>
          <button onClick={() => setReload(value => value + 1)} className="mt-3 underline">
            Try Again
          </button>
        </div>
      )}
      {results && (products.length ? (
        <>
          {params.get('view') === 'table' ? (
            <ProductsTable
              products={products}
              competitors={competitors}
              stockData={stock}
              formatPrice={loadingCurrency ? () => '…' : formatPrice}
            />
          ) : (
            <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-4">
              {products.map(product => (
                <ProductCard
                  key={product.id}
                  product={product}
                  competitors={competitors}
                  stockData={stock}
                  formatPrice={loadingCurrency ? () => '…' : formatPrice}
                />
              ))}
            </div>
          )}
          <Pagination totalItems={totalCount} itemsPerPage={itemsPerPage} currentPage={page} />
        </>
      ) : (
        <div className="rounded-lg border border-dashed border-gray-300 bg-white p-12 text-center">
          <h3 className="text-sm font-medium text-gray-900">No products found</h3>
          <p className="mt-1 text-sm text-gray-500">Try adjusting your filters or add new products.</p>
        </div>
      ))}
    </>
  );
}
