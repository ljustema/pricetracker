'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { calculateMargin, type MarginReport } from '../margins';

const pageSize = 25;
const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' });
const integer = new Intl.NumberFormat('en-GB');

function MarginTable({ report }: { report: MarginReport }) {
  const [query, setQuery] = useState('');
  const [brand, setBrand] = useState('');
  const [view, setView] = useState('all');
  const [vatText, setVat] = useState('25');
  const [targetText, setTarget] = useState('32');
  const [page, setPage] = useState(0);
  const vat = vatText === '' ? NaN : Number(vatText);
  const target = targetText === '' ? NaN : Number(targetText);
  const valid = calculateMargin(1, 1, vat, target) !== null;

  const money = useMemo(() => new Intl.NumberFormat('en-GB', {
    style: 'currency', currency: report.currency,
  }), [report.currency]);
  const brands = useMemo(() => Array.from(new Set(report.products.map(p => p.brand || 'Unbranded')))
    .sort((a, b) => a.localeCompare(b, 'sv')), [report.products]);
  const scoped = useMemo(() => {
    const term = query.trim().toLowerCase();
    return report.products.filter(p =>
      (!brand || (p.brand || 'Unbranded') === brand) &&
      (!term || [p.name, p.sku, p.ean, p.supplier].some(field => field?.toLowerCase().includes(term)))
    ).flatMap(p => {
      const current = calculateMargin(p.price, p.cost, vat, target);
      if (!current) return [];
      const match = p.lowest == null ? null : calculateMargin(p.lowest, p.cost, vat, target);
      return [{ ...p, current, match }];
    }).sort((a, b) => a.current.margin - b.current.margin || a.name.localeCompare(b.name));
  }, [brand, query, report.products, target, vat]);
  const below = scoped.filter(p => p.current.below);
  const atRisk = scoped.filter(p => p.lowest != null && p.lowest < p.price && p.match?.below);
  const rows = view === 'risk' ? atRisk : view === 'below' ? below : scoped;
  const count = report.products.length;
  const summary = [
    ['Products with cost data', integer.format(count) + ' / ' + integer.format(report.total)],
    ['Missing cost', integer.format(report.total - count)],
    ['Below target at imported price', valid ? integer.format(below.length) : '—'],
    ['Below target at a lower competing price', valid ? integer.format(atRisk.length) : '—'],
  ];

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Estimated gross margin</CardTitle>
          <p className="text-sm text-muted-foreground">
            Imported retail prices include VAT and reflect the date shown. Costs exclude VAT and come from the catalog or the latest listed price
            from a single active supplier. Products without a reliable cost are excluded. Shipping and overhead are excluded.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-4">
            <label className="text-sm font-medium">VAT (%)
              <Input type="number" step="any" min={0} max={100} value={vatText} className="mt-1 w-28"
                onChange={e => { setVat(e.target.value); setPage(0); }} />
            </label>
            <label className="text-sm font-medium">Target margin (%)
              <Input type="number" step="any" min={0} max={99.99} value={targetText} className="mt-1 w-32"
                onChange={e => { setTarget(e.target.value); setPage(0); }} />
            </label>
            <p className="max-w-md text-sm text-muted-foreground">These inputs only change this estimate. Your shop settings stay unchanged.</p>
          </div>
          {!valid && <p role="alert" className="text-sm text-red-700">Enter VAT from 0 to 100 and a margin from 0 to less than 100.</p>}
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {summary.map(([label, value]) => (
              <div key={label} className="rounded-lg border bg-slate-50 p-4">
                <p className="text-sm text-slate-600">{label}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-slate-950">{value}</p>
              </div>
            ))}
          </div>
          {(brand || query) && <p className="text-sm text-muted-foreground">The two target counts reflect your brand and search filters.</p>}
        </CardContent>
      </Card>
      {count === 0 ? (
        <Card><CardContent className="pt-6">Add net costs to your private catalog or connect a supplier to see product margins.</CardContent></Card>
      ) : valid && (
        <Card>
          <CardHeader>
            <CardTitle>Product margins</CardTitle>
            <p className="text-sm text-muted-foreground">
              Lowest margins first. The minimum gross price is rounded up to a whole {report.currency}.
              The comparison uses the lowest price verified in the last 72 hours. Actual shop discounts depend on the matching rules.
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-end gap-3 text-sm font-medium">
              <label className="min-w-0 flex-1 basis-52">Search products
                <Input type="search" className="mt-1" placeholder="Product, SKU, EAN or supplier" value={query}
                  onChange={e => { setQuery(e.target.value); setPage(0); }} />
              </label>
              <label className="min-w-0">Brand
                <select className="mt-1 block h-10 w-full rounded-md border bg-background px-3" value={brand}
                  onChange={e => { setBrand(e.target.value); setPage(0); }}>
                  <option value="">All brands</option>
                  {brands.map(name => <option key={name}>{name}</option>)}
                </select>
              </label>
              <label>Show
                <select className="mt-1 block h-10 rounded-md border bg-background px-3" value={view}
                  onChange={e => { setView(e.target.value); setPage(0); }}>
                  <option value="all">All products with cost</option>
                  <option value="below">Below target at imported price</option>
                  <option value="risk">Below target if matched</option>
                </select>
              </label>
            </div>
            {rows.length ? <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Product</TableHead>
                    <TableHead className="text-right">Net cost</TableHead>
                    <TableHead className="text-right">Retail</TableHead>
                    <TableHead className="text-right">Margin</TableHead>
                    <TableHead className="text-right">Minimum price</TableHead>
                    <TableHead className="text-right">Competitor</TableHead>
                    <TableHead className="text-right">Margin at that price</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.slice(page * pageSize, (page + 1) * pageSize).map(p => (
                    <TableRow key={p.id} className="text-right tabular-nums">
                      <TableCell className="min-w-48 text-left">
                        <Link className="font-medium text-indigo-700 hover:underline" href={`/app-routes/products/${p.id}`} prefetch={false}>{p.name}</Link>
                        <p className="text-xs text-muted-foreground">{[p.brand, p.sku, p.ean].filter(Boolean).join(' · ')}</p>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        {money.format(p.cost)}
                        <p className="text-xs text-muted-foreground">{p.supplier || 'Catalog'} {p.quote_date && date.format(new Date(p.quote_date))}</p>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{money.format(p.price)}
                        {p.imported && <p className="text-xs text-muted-foreground">{date.format(new Date(p.imported))}</p>}
                      </TableCell>
                      <TableCell className={p.current.below ? 'font-medium text-red-700' : ''}>
                        {p.current.margin.toFixed(2)}%
                        {p.current.below && <p className="text-xs">Below target</p>}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{money.format(p.current.minimum)}</TableCell>
                      <TableCell className="whitespace-nowrap">{p.lowest === null ? '—' : money.format(p.lowest)}</TableCell>
                      <TableCell className={p.match?.below ? 'font-medium text-red-700' : ''}>
                        {p.match ? p.match.margin.toFixed(2) + '%' : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span aria-live="polite" className="text-sm text-muted-foreground">
                  {page * pageSize + 1}–{Math.min((page + 1) * pageSize, rows.length)} of {integer.format(rows.length)} products
                </span>
                <div className="flex gap-2">
                  <Button variant="outline" disabled={!page} onClick={() => setPage(n => n - 1)}>Previous</Button>
                  <Button variant="outline" disabled={(page + 1) * pageSize >= rows.length} onClick={() => setPage(n => n + 1)}>Next</Button>
                </div>
              </div>
            </> : <p role="status">No products match these filters.</p>}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

export default function MarginAnalysisTab() {
  const [report, setReport] = useState<MarginReport>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/insights/margins', { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!controller.signal.aborted) setReport(data);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt]);

  if (failed) return <div role="alert" className="flex items-center gap-3">
    Could not load margins.
    <Button variant="outline" onClick={() => { setFailed(false); retry(n => n + 1); }}>Retry</Button>
  </div>;
  if (!report) return <p role="status">Loading cost and price data…</p>;
  return <MarginTable report={report} />;
}
