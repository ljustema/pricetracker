"use client";

import { useSearchParams } from 'next/navigation';
import type { Competitor } from '@/lib/services/competitor-service';
import ProductsPageContent from './products-page-content';
import { readProductFilters, updateProductFilters, type ComplexFiltersState } from './product-filters';

interface ProductsClientWrapperProps {
  initialCompetitors: Competitor[];
  initialBrands: { id: string; name: string }[];
  initialSuppliers: { id: string; name: string }[];
}

export default function ProductsClientWrapper(props: ProductsClientWrapperProps) {
  // Reading from the current URL also restores filters on Back/Forward and deep links.
  const searchParams = useSearchParams();
  const filters = readProductFilters(searchParams, props.initialBrands);

  function handleChange(changes: Partial<ComplexFiltersState>) {
    // All list data is fetched on the client. Keep these changes local to the page
    // and merge rapid edits against the latest URL, even before React re-renders.
    const query = updateProductFilters(window.location.search, changes);
    const url = window.location.pathname + (query ? '?' + query : '');
    if (url !== window.location.pathname + window.location.search) {
      window.history.pushState(null, '', url);
    }
  }

  return (
    <ProductsPageContent
      {...props}
      complexFilters={filters}
      onComplexFilterChange={handleChange}
    />
  );
}
