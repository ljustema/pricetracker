'use client';

import { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  RotateCw,
} from 'lucide-react';
import Link from 'next/link';
import Image from 'next/image';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { BarChart, DonutChart } from '@/components/charts';
import type { Format, Report, Row, View } from '@/app/api/insights/stock-analysis/reports';

const amounts = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2 });
const prices = new Intl.NumberFormat('sv-SE', { style: 'currency', currency: 'SEK' });
const dates = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm',
  dateStyle: 'short',
  timeStyle: 'short',
});
function display(value: Row[string], kind?: Format) {
  if (value == null || value === '') return '—';
  if (kind === 'text') return String(value);
  if (kind === 'date')
    return Number.isFinite(Date.parse(String(value))) ? dates.format(new Date(value)) : '—';
  if (!Number.isFinite(Number(value))) return '—';
  if (kind === 'money') return prices.format(Number(value));
  if (kind === 'percent') return amounts.format(Number(value)) + '%';
  return amounts.format(Number(value));
}
function safeLink(url: Row[string]) {
  if (typeof url !== 'string') return undefined;
  try {
    const link = new URL(url);
    if (['https:', 'http:'].includes(link.protocol)) return link.href;
  } catch {
    return undefined;
  }
}
const labels: Record<View, string> = {
  sales: 'Estimated sales by product',
  brands: 'Brand performance',
  turnover: 'Turnover by listing',
  'current-stock': 'Latest stock by listing',
  'brand-products': 'Stock by competitor',
  availability: 'Availability by brand',
  'sales-detail': 'Estimated sales by listing',
  'price-ranges': 'Estimated sales by price range',
};

type TableProps = { view: View; query: string; path?: string; onBrand?: (brand: string) => void };
export function StockReport({ view, query, path = view, onBrand }: TableProps) {
  const [sort, setSort] = useState<{ key: string; direction: string } | null>(null);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('all');
  const [report, setReport] = useState<Report | null>(null);
  const [failure, setFailure] = useState('');
  const [retry, setRetry] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const compact = view === 'brand-products' || view === 'sales-detail';
  const params = new URLSearchParams(query);
  if (sort) {
    params.set('sort', sort.key);
    params.set('direction', sort.direction);
  }
  params.set('stock_status', status);
  params.set('page', String(page));
  const url = '/api/insights/stock-analysis/' + path + '?' + params;
  useEffect(() => {
    const request = new AbortController();
    setReport(null);
    setFailure('');
    setExportError('');
    async function load() {
      try {
        const response = await fetch(url, { signal: request.signal, cache: 'no-store' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !Array.isArray(data.data))
          throw new Error(data.error || 'Could not load stock data.');
        if (!request.signal.aborted) setReport(data);
      } catch (error) {
        if (!request.signal.aborted)
          setFailure(error instanceof Error ? error.message : 'Cannot load this report.');
      }
    }
    load();
    return () => request.abort();
  }, [url, retry]);

  async function download() {
    setExporting(true);
    setExportError('');
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'csv' }),
      });
      if (!response.ok || !response.headers.get('content-type')?.includes('text/csv')) throw new Error();
      const blob = await response.blob();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download =
        response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] || view + '.csv';
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch {
      setExportError('Could not export this report. Please try again.');
    } finally {
      setExporting(false);
    }
  }
  if (failure)
    return (
      <div role="alert" className="rounded-lg border border-red-200 p-6 text-red-700">
        {failure}
        <Button className="ml-3" variant="outline" onClick={() => setRetry(retry + 1)}>
          Retry
        </Button>
      </div>
    );
  if (!report)
    return (
      <div
        role="status"
        className="flex items-center justify-center gap-2 p-12 text-sm text-muted-foreground"
      >
        <RotateCw className="h-4 w-4 animate-spin" /> Loading stock data…
      </div>
    );
  const { summary, data, columns, cards, charts, total, pageSize } = report;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const stocks = view === 'brand-products' || view === 'current-stock';
  const options = stocks
    ? [
        ['all', 'All listings', 'totalProducts'],
        ['in_stock', 'In stock', 'productsInStock'],
        ['out_of_stock', 'Out of stock', 'productsOutOfStock'],
        ['pre-order', 'Lead time / upcoming', 'preorderProducts'],
        ['unknown', 'Unknown', 'unknownProducts'],
      ]
    : view === 'turnover'
      ? [
          ['all', 'All listings', 'totalProducts'],
          ['dead', 'Dead stock', 'deadStockCount'],
        ]
      : [];
  if (!total && status === 'all')
    return (
      <Card>
        <CardContent className="space-y-2 py-12 text-center">
          <p className="font-medium">
            {stocks || view === 'availability'
              ? 'No stock changes recorded for these filters.'
              : view === 'turnover'
                ? 'No stock history for this period.'
                : 'No measurable stock declines for this selection.'}
          </p>
          <p className="text-sm text-muted-foreground">
            {stocks || view === 'availability'
              ? 'Try a different brand or competitor.'
              : 'Try another period or competitor. Some stores report availability without quantities.'}
          </p>
        </CardContent>
      </Card>
    );
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:flex">
        {cards.map(([key, label, format]) => (
          <Card key={key} className="min-w-0 flex-1">
            <CardContent className="p-4">
              <p className="text-xs font-medium text-muted-foreground">{label}</p>
              <p className="mt-1 break-words text-lg font-semibold tabular-nums">
                {display(summary[key], format)}
              </p>
            </CardContent>
          </Card>
        ))}
      </div>
      {summary.pricedUnits != null && Number(summary.pricedUnits) < Number(summary.totalSales) && (
        <p className="text-sm text-amber-800">
          Historical SEK prices available for {display(summary.pricedUnits)} of {display(summary.totalSales)}{' '}
          units. Value excludes unpriced units.
        </p>
      )}
      {stocks && (
        <p className="text-sm text-muted-foreground">
          Stock value uses {display(summary.valuedListings)} of {display(summary.totalProducts)} listings with
          both a quantity and a verified price. Average measured quantity: {display(summary.avgStockLevel)}.
        </p>
      )}
      {!compact && (
        <div className="grid gap-4 lg:grid-cols-2">
          {charts.map((chart) => (
            <Card key={chart.title} className="min-w-0">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">{chart.title}</CardTitle>
              </CardHeader>
              <CardContent>
                {!chart.data.length ? (
                  <p className="py-16 text-center text-sm text-muted-foreground">
                    No measured values to plot.
                  </p>
                ) : chart.type === 'bar' ? (
                  <BarChart
                    data={chart.data}
                    xKey="name"
                    yKey="value"
                    height={240}
                    formatValue={(v) => display(v, chart.format)}
                    formatLabel={(s) => (String(s).length > 18 ? String(s).slice(0, 17) + '…' : String(s))}
                  />
                ) : (
                  <DonutChart
                    data={chart.data}
                    dataKey="value"
                    nameKey="name"
                    height={240}
                    outerRadius={72}
                    innerRadius={45}
                    formatValue={(v) => display(v)}
                  />
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      <Card className="overflow-hidden">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0 px-4 py-3">
          <CardTitle className="text-base">{labels[view]}</CardTitle>
          <div className="flex flex-wrap gap-2">
            {options.length > 0 && (
              <select
                aria-label="Listing status"
                className="rounded-md border bg-background px-2 text-sm"
                value={status}
                onChange={(event) => {
                  setStatus(event.target.value);
                  setPage(1);
                }}
              >
                {options.map(([id, text, key]) => (
                  <option key={id} value={id}>
                    {text} ({display(summary[key])})
                  </option>
                ))}
              </select>
            )}
            <Button size="sm" variant="outline" disabled={!total || exporting} onClick={download}>
              <Download className="mr-2 h-4 w-4" />
              {exporting ? 'Exporting…' : 'Export CSV'}
            </Button>
          </div>
          {exportError && (
            <p role="alert" className="w-full text-sm text-red-600">
              {exportError}
            </p>
          )}
        </CardHeader>
        {total === 0 ? (
          <p className="p-6 text-sm text-muted-foreground">No listings match this status.</p>
        ) : (
          <div className="max-h-[55vh] overflow-auto">
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 z-10 bg-slate-50 text-xs font-medium text-slate-600">
                <tr>
                  {columns.map(([key, label]) => (
                    <th
                      className="whitespace-nowrap px-4 py-3"
                      key={key}
                      aria-sort={
                        report.sort !== key ? 'none' : report.direction === 'asc' ? 'ascending' : 'descending'
                      }
                    >
                      <button
                        type="button"
                        className="inline-flex items-center gap-1"
                        onClick={() => {
                          const asc =
                            report.sort === key
                              ? report.direction === 'desc'
                              : ['brand', 'product_name', 'price_range', 'competitor_name'].includes(key);
                          setSort({ key, direction: asc ? 'asc' : 'desc' });
                          setPage(1);
                        }}
                      >
                        {label}
                        {report.sort === key &&
                          (report.direction === 'asc' ? (
                            <ArrowUp className="h-3 w-3" />
                          ) : (
                            <ArrowDown className="h-3 w-3" />
                          ))}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.map((row) => (
                  <tr
                    key={
                      String(row.product_id || row.price_range || row.brand) + ':' + String(row.competitor_id)
                    }
                    className="hover:bg-slate-50"
                  >
                    {columns.map(([key, , format]) => {
                      const text = display(row[key], format);
                      const image =
                        key === 'product_name' && view === 'sales-detail'
                          ? safeLink(row.image_url)
                          : undefined;
                      const link = key === 'competitor_name' ? safeLink(row.competitor_url) : undefined;
                      return (
                        <td
                          key={key}
                          className={
                            key === 'product_name'
                              ? 'min-w-60 px-4 py-3'
                              : 'whitespace-nowrap px-4 py-3 tabular-nums'
                          }
                        >
                          {key === 'product_name' ? (
                            <Link
                              className="flex items-center gap-2 font-medium text-blue-700 hover:underline"
                              prefetch={false}
                              href={'/app-routes/products/' + row.product_id}
                              target="_blank"
                            >
                              {image && (
                                <Image
                                  src={image}
                                  alt=""
                                  width={40}
                                  height={40}
                                  unoptimized
                                  className="h-10 w-10 shrink-0 rounded object-contain"
                                />
                              )}
                              {text}
                            </Link>
                          ) : key === 'brand' && onBrand ? (
                            <button
                              type="button"
                              className="font-medium text-blue-700 hover:underline"
                              onClick={() => onBrand(text)}
                            >
                              {text}
                            </button>
                          ) : link ? (
                            <a
                              href={link}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-blue-700 hover:underline"
                            >
                              {text}
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          ) : key === 'availability' || key === 'stock_status' ? (
                            <span
                              className={
                                'rounded-md px-2 py-1 text-xs font-medium ' +
                                (text === 'In stock' || text === 'Active'
                                  ? 'bg-emerald-50 text-emerald-800'
                                  : text === 'Out of stock' || text === 'Dead Stock'
                                    ? 'bg-red-50 text-red-800'
                                    : 'bg-slate-100 text-slate-700')
                              }
                            >
                              {text}
                            </span>
                          ) : (
                            text
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!!total && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-sm text-muted-foreground">
            <span>
              {display((report.page - 1) * pageSize + 1)}–{display(Math.min(total, report.page * pageSize))}{' '}
              of {display(total)} · CSV includes all matching rows
            </span>
            {pages > 1 && (
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" disabled={report.page === 1} onClick={() => setPage(1)}>
                  First
                </Button>
                <Button
                  aria-label="Previous page"
                  variant="outline"
                  size="sm"
                  disabled={report.page === 1}
                  onClick={() => setPage(report.page - 1)}
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <span>
                  {report.page} / {pages}
                </span>
                <Button
                  aria-label="Next page"
                  variant="outline"
                  size="sm"
                  disabled={report.page === pages}
                  onClick={() => setPage(report.page + 1)}
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={report.page === pages}
                  onClick={() => setPage(pages)}
                >
                  Last
                </Button>
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}

interface BrandStockModalProps {
  isOpen: boolean;
  onClose: () => void;
  brand: string;
  competitorId?: string;
}
export default function BrandStockModal({ isOpen, onClose, brand, competitorId }: BrandStockModalProps) {
  const query = new URLSearchParams({ brand, competitor_id: competitorId || 'all' }).toString();
  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] !max-w-[95vw] overflow-y-auto lg:!max-w-6xl">
        <DialogHeader>
          <DialogTitle>{brand} · Current stock</DialogTitle>
        </DialogHeader>
        {isOpen && <StockReport key={query} view="brand-products" query={query} />}
      </DialogContent>
    </Dialog>
  );
}
