"use client";

import Link from "next/link";
import { useState, useEffect, useRef } from "react";
import { UploadIcon, PlusIcon, GitMergeIcon, DownloadIcon, RefreshCwIcon } from "lucide-react";
import CSVUploadForm from "./csv-upload-form";
import CSVExportDialog from "./csv-export-dialog";
import { exportRequest, type ComplexFiltersState } from '@/app/app-routes/products/product-filters';
import { refreshState } from './price-refresh';

export default function ProductsHeader({ filters }: { filters: ComplexFiltersState }) {
  const [showCSVUploadForm, setShowCSVUploadForm] = useState(false);
  const [showExportDialog, setShowExportDialog] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isRefreshingPrices, setIsRefreshingPrices] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [counts, setCounts] = useState({ duplicates: 0 });
  const [isLoadingCounts, setIsLoadingCounts] = useState(true);
  const refresh = useRef<AbortController | null>(null);
  useEffect(() => () => refresh.current?.abort(), []);

  // Function to fetch counts
  const fetchCounts = async () => {
    try {
      const response = await fetch('/api/products/counts');
      if (response.ok) {
        const data = await response.json();
        setCounts(data);
      }
    } catch (error) {
      console.error('Error fetching counts:', error);
    } finally {
      setIsLoadingCounts(false);
    }
  };

  const handleRefreshPrices = async () => {
    if (refresh.current) return;
    const controller = new AbortController();
    refresh.current = controller;
    const { signal } = controller;
    setIsRefreshingPrices(true);
    setRefreshMessage(null);

    try {
      const response = await fetch('/api/products/refresh-prices', { method: 'POST', signal });
      const baseline = await response.json();
      if (!response.ok || !baseline.success) throw new Error(baseline.error || 'Failed to start refresh.');
      setRefreshMessage({ type: 'success', text: 'Updating the price list from collected data…' });

      for (let attempt = 0; attempt < 120; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (signal.aborted) return;
        const response = await fetch('/api/products/refresh-prices-status', { cache: 'no-store', signal });
        if (!response.ok) throw new Error('Could not check the refresh status.');
        const { status } = await response.json();
        if (signal.aborted) return;
        const state = refreshState(baseline, status);
        if (state === 'failed') throw new Error('The database could not refresh the price list.');
        if (state === 'complete') {
          window.location.reload();
          return;
        }
      }
      throw new Error('The refresh has not been confirmed yet. Check again in a few minutes.');
    } catch (error) {
      if (!signal.aborted) setRefreshMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to refresh the price list.',
      });
    } finally {
      if (!signal.aborted) {
        setIsRefreshingPrices(false);
        refresh.current = null;
      }
    }
  };

  // Fetch counts for notification badges
  useEffect(() => {
    fetchCounts();

    // Refresh counts every 30 seconds
    const interval = setInterval(fetchCounts, 30000);

    // Listen for custom events to refresh counts immediately
    const handleRefreshCounts = () => {
      fetchCounts();
    };

    window.addEventListener('refreshProductCounts', handleRefreshCounts);

    return () => {
      clearInterval(interval);
      window.removeEventListener('refreshProductCounts', handleRefreshCounts);
    };
  }, []);

  const handleCSVUploadSuccess = () => {
    setShowCSVUploadForm(false);
    // Refresh the page to show the new products
    window.location.reload();
  };

  const exportFilters = exportRequest(filters);

  return (
    <div className="mb-8">
      {showCSVUploadForm ? (
        <CSVUploadForm
          onSuccess={handleCSVUploadSuccess}
          onCancel={() => setShowCSVUploadForm(false)}
        />
      ) : (
        <div className="flex items-center justify-between">
          <h1 className="text-3xl font-bold">Products</h1>
          <div className="flex space-x-3">
            <button
              onClick={handleRefreshPrices}
              disabled={isRefreshingPrices}
              className="flex items-center rounded-md bg-white px-4 py-2 text-sm font-medium text-gray-700 border border-gray-300 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:opacity-50"
              title="Refresh the list using previously collected prices"
            >
              <RefreshCwIcon className={`h-4 w-4 mr-2 ${isRefreshingPrices ? 'animate-spin' : ''}`} />
              {isRefreshingPrices ? "Updating..." : "Update Prices"}
            </button>
            <button
              onClick={() => setShowExportDialog(true)}
              disabled={isExporting}
              className="flex items-center rounded-md bg-white px-4 py-2 text-sm font-medium text-gray-700 border border-gray-300 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:opacity-50"
            >
              <DownloadIcon className="h-4 w-4 mr-2" />
              {isExporting ? "Exporting..." : "Download CSV"}
            </button>
            <button
              onClick={() => setShowCSVUploadForm(true)}
              className="flex items-center rounded-md bg-white px-4 py-2 text-sm font-medium text-gray-700 border border-gray-300 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
            >
              <UploadIcon className="h-4 w-4 mr-2" />
              Upload CSV
            </button>

            <Link
              href="/app-routes/products/duplicates"
              className="flex items-center relative rounded-md bg-white px-4 py-2 text-sm font-medium text-gray-700 border border-gray-300 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
            >
              <GitMergeIcon className="h-4 w-4 mr-2" />
              Merge Duplicates
              {!isLoadingCounts && counts.duplicates > 0 && (
                <span className="absolute -top-2 -right-2 inline-flex items-center justify-center px-2 py-1 text-xs font-bold leading-none text-white transform translate-x-1/2 -translate-y-1/2 bg-red-600 rounded-full">
                  {counts.duplicates}
                </span>
              )}
            </Link>
            <Link
              href="/app-routes/products/new"
              className="flex items-center rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
            >
              <PlusIcon className="h-4 w-4 mr-2" />
              Add Product
            </Link>
          </div>

          {/* CSV Export Dialog */}
          <CSVExportDialog
            open={showExportDialog}
            onOpenChange={setShowExportDialog}
            exportFilters={exportFilters}
            isExporting={isExporting}
            setIsExporting={setIsExporting}
          />
        </div>
      )}

      {/* Refresh message notification */}
      {refreshMessage && (
        <div className={`mt-4 p-3 rounded-md text-sm font-medium ${
          refreshMessage.type === 'success'
            ? 'bg-green-50 text-green-800 border border-green-200'
            : 'bg-red-50 text-red-800 border border-red-200'
        }`}>
          {refreshMessage.text}
        </div>
      )}
    </div>
  );
}
