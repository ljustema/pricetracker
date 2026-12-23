"use client";

import React, { useState, useEffect } from "react";
import type { ComplexFiltersState } from './product-filters';
import MultiSelectDropdown from '@/components/ui/multi-select-dropdown';

interface ProductsFilterProps {
  brands: { id: string; name: string }[];
  competitors: { id: string; name: string }[];
  suppliers: { id: string; name: string }[];
  // Receive current complex filter state from parent
  currentFilters: ComplexFiltersState;
  // Callback to notify parent of complex filter changes
  onComplexFilterChange: (newFilters: Partial<ComplexFiltersState>) => void;
}

export default function ProductsFilter({
  brands,
  competitors,
  suppliers,
  currentFilters, // Use prop for current state
  onComplexFilterChange, // Use callback for changes
}: ProductsFilterProps) {
  // No need for router as URL updates are handled by the parent

  // Local state for sort dropdown - derive from currentFilters prop
  // # Reason: Use currentFilters as the single source of truth for sort state
  const sortBy = `${currentFilters.sortBy}-${currentFilters.sortOrder}`;


  // Local state for search input - ensure it's always a string
  const [searchValue, setSearchValue] = useState(currentFilters.search || "");

  useEffect(() => {
    setSearchValue(currentFilters.search);
  }, [currentFilters.search]);

  // Handler for immediate search input change (updates UI instantly)
  const handleSearchInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    // Just update the local state, don't trigger search
    setSearchValue(e.target.value);
  };

  // Handler for search form submission
  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    // Trigger search on form submission
    onComplexFilterChange({ search: searchValue });
  };

  // Handler for clearing the search
  const handleClearSearch = () => {
    setSearchValue("");
    onComplexFilterChange({ search: "" });
  };

  // Handler for resetting all filters
  const handleResetFilters = () => {
    setSearchValue("");
    onComplexFilterChange({
      brand: "",
      category: "",
      competitor: [],
      supplier: [], // Add missing supplier field
      search: "",
      inactive: false,
      has_price: false,
      not_our_products: false, // Add missing not_our_products field
      price_lower_than_competitors: false,
      price_higher_than_competitors: false,
      in_stock_only: false,
      our_products_with_competitor_prices: false,
      our_products_with_supplier_prices: false,
      sortBy: "created_at",
      sortOrder: "desc",
      itemsPerPage: 16
    });
  };

  // # Reason: No longer managing URL updates directly in this component.


  return (
    <div className="mb-6 space-y-4">
      {/* Search input with form */}
      <form onSubmit={handleSearchSubmit} className="relative mb-2">
        <div className="flex items-center">
          <div className="relative flex-grow">
            <input
              type="text"
              placeholder="Search products..."
              className={`w-full rounded-l-md border py-2 pl-10 pr-8 focus:outline-none focus:ring-indigo-500 text-sm ${
                currentFilters.search ? 'border-indigo-500 bg-indigo-50' : 'border-gray-300'
              }`}
              value={searchValue}
              onChange={handleSearchInputChange}
            />
            <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3">
              <svg
                className={`h-5 w-5 ${currentFilters.search ? 'text-indigo-500' : 'text-gray-400'}`}
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
            </div>
            {searchValue && (
              <button
                type="button"
                onClick={handleClearSearch}
                className="absolute inset-y-0 right-0 flex items-center pr-3 text-gray-500 hover:text-gray-700"
                aria-label="Clear search"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>
          <button
            type="submit"
            className="rounded-r-md border border-l-0 border-gray-300 bg-indigo-50 px-4 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
          >
            Search
          </button>
        </div>
        {currentFilters.search && (
          <div className="mt-2 flex items-center text-sm text-indigo-600">
            <span className="mr-2">Showing results for:</span>
            <span className="font-medium">{currentFilters.search}</span>
            <button
              type="button"
              onClick={handleClearSearch}
              className="ml-2 text-indigo-500 hover:text-indigo-700 underline"
            >
              Clear
            </button>
          </div>
        )}
      </form>

      <div className="grid gap-4 md:grid-cols-6">
        <div>
          <label htmlFor="brand" className="block text-sm font-medium text-gray-700">
            Brand
          </label>
          <select
            id="brand"
            className="mt-1 block w-full rounded-md border-gray-300 py-2 pl-3 pr-10 text-base focus:border-indigo-500 focus:outline-none focus:ring-indigo-500 sm:text-sm"
            value={currentFilters.brand} // Controlled by prop
            onChange={(e) => {
              const newBrandValue = e.target.value;
              // # Reason: Update the complex filter state in the parent.
              onComplexFilterChange({ brand: newBrandValue });
            }}
          >
            <option value="">All Brands</option>
            {brands.map((brand) => (
              <option key={brand.id} value={brand.id}>
                {brand.name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <MultiSelectDropdown
            options={competitors}
            selectedValues={currentFilters.competitor}
            onChange={(selectedValues) => {
              // # Reason: Update the complex filter state in the parent.
              onComplexFilterChange({ competitor: selectedValues });
            }}
            placeholder="All Competitors"
            label="Competitors"
            id="competitor"
          />
        </div>

        <div>
          <MultiSelectDropdown
            options={suppliers}
            selectedValues={currentFilters.supplier}
            onChange={(selectedValues) => {
              // # Reason: Update the complex filter state in the parent.
              onComplexFilterChange({ supplier: selectedValues });
            }}
            placeholder="All Suppliers"
            label="Suppliers"
            id="supplier"
          />
        </div>

        <div>
          <label htmlFor="sort" className="block text-sm font-medium text-gray-700">
            Sort By
          </label>
          <select
            id="sort"
            className="mt-1 block w-full rounded-md border-gray-300 py-2 pl-3 pr-10 text-base focus:border-indigo-500 focus:outline-none focus:ring-indigo-500 sm:text-sm"
            value={sortBy} // Controlled by local state
            onChange={(e) => {
              const newSortValue = e.target.value;

              // Split the value into sortBy and sortOrder parts
              const [field, order] = newSortValue.split('-');

              // Update both sortBy and sortOrder in the parent's complexFilters state
              onComplexFilterChange({
                sortBy: field,
                sortOrder: order as 'asc' | 'desc'
              });
            }}
          >
            {/* Use combined values like field-order */}
            <option value="name-asc">Name (A-Z)</option>
            <option value="name-desc">Name (Z-A)</option>
            <option value="created_at-desc">Newest First</option>
            <option value="created_at-asc">Oldest First</option>
            <option value="stock_quantity-desc">Most in Stock</option>
            <option value="stock_quantity-asc">Least in Stock</option>
            <option value="competitor_count-desc">Most Competitors</option>
            <option value="competitor_count-asc">Least Competitors</option>
            {/* Add other sort options as needed */}
          </select>
        </div>

        <div>
          <label htmlFor="filter" className="block text-sm font-medium text-gray-700">
            Filter
          </label>
          <select
            id="filter"
            className="mt-1 block w-full rounded-md border-gray-300 py-2 pl-3 pr-10 text-base focus:border-indigo-500 focus:outline-none focus:ring-indigo-500 sm:text-sm"
            value={
              currentFilters.inactive ? "inactive" :
              currentFilters.has_price ? "our_products" :
              currentFilters.not_our_products ? "not_our_products" :
              currentFilters.price_lower_than_competitors ? "price_lower" :
              currentFilters.price_higher_than_competitors ? "price_higher" :
              currentFilters.in_stock_only ? "in_stock" :
              currentFilters.our_products_with_competitor_prices ? "our_products_with_competitor_prices" :
              currentFilters.our_products_with_supplier_prices ? "our_products_with_supplier_prices" :
              "all"
            }
            onChange={(e) => {
              const value = e.target.value;
              // Reset all filters first
              const resetFilters = {
                inactive: false,
                has_price: false,
                not_our_products: false,
                price_lower_than_competitors: false,
                price_higher_than_competitors: false,
                in_stock_only: false,
                our_products_with_competitor_prices: false,
                our_products_with_supplier_prices: false
              };

              // Set the selected filter
              switch (value) {
                case "inactive":
                  onComplexFilterChange({ ...resetFilters, inactive: true });
                  break;
                case "our_products":
                  onComplexFilterChange({ ...resetFilters, has_price: true });
                  break;
                case "not_our_products":
                  onComplexFilterChange({ ...resetFilters, not_our_products: true });
                  break;
                case "price_lower":
                  onComplexFilterChange({ ...resetFilters, price_lower_than_competitors: true });
                  break;
                case "price_higher":
                  onComplexFilterChange({ ...resetFilters, price_higher_than_competitors: true });
                  break;
                case "in_stock":
                  onComplexFilterChange({ ...resetFilters, in_stock_only: true });
                  break;
                case "our_products_with_competitor_prices":
                  onComplexFilterChange({ ...resetFilters, our_products_with_competitor_prices: true });
                  break;
                case "our_products_with_supplier_prices":
                  onComplexFilterChange({ ...resetFilters, our_products_with_supplier_prices: true });
                  break;
                default:
                  onComplexFilterChange(resetFilters);
                  break;
              }
            }}
          >
            <option value="all">All Products</option>
            <option value="inactive">Inactive Products</option>
            <option value="our_products">Our Products</option>
            <option value="not_our_products">Not Our Products</option>
            <option value="price_lower">Price lower than competitor</option>
            <option value="price_higher">Price higher than competitor</option>
            <option value="in_stock">In Stock Only</option>
            <option value="our_products_with_competitor_prices">Our products with competitor prices</option>
            <option value="our_products_with_supplier_prices">Our products with supplier prices</option>
          </select>
        </div>

        {/* Reset Filters Button */}
        <div className="flex items-end">
          <button
            type="button"
            onClick={handleResetFilters}
            className="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
          >
            Reset Filters
          </button>
        </div>
      </div>
    </div>
  );
}
