'use client';

import { useState, useEffect } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Filter, RotateCw, BarChart3, Building2, Archive, CheckCircle, Zap, Target } from 'lucide-react';
import type { View } from '@/app/api/insights/stock-analysis/reports';
import BrandProductsModal from '@/components/insights/BrandProductsModal';
import BrandStockModal, { StockReport } from '@/components/insights/BrandStockModal';

type Competitor = { id: string; name: string };
interface Props {
  competitors?: Competitor[];
}
const modules = [
  { id: 'sales', title: 'Sales', icon: BarChart3 },
  { id: 'brands', title: 'Brands', icon: Building2 },
  { id: 'current-stock', title: 'Stock', icon: Archive },
  { id: 'availability', title: 'Availability', icon: CheckCircle },
  { id: 'turnover', title: 'Turnover', icon: Zap },
  { id: 'price-ranges', title: 'Price Ranges', icon: Target },
] as const;
const field = 'mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm font-normal disabled:opacity-50';
const swedishDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' });
type Choices = {
  competitors: Competitor[];
  brands: string[];
  summary: { firstChange: string | null; lastChange: string | null };
};

export default function StockAnalysisTab({ competitors = [] }: Props) {
  const today = swedishDate.format(new Date());
  const [view, setView] = useState<View>('sales');
  const [competitorId, setCompetitor] = useState('all');
  const [brand, setBrand] = useState('');
  const [startDate, setStart] = useState(today.slice(0, 8) + '01');
  const [endDate, setEnd] = useState(today);
  const [deadDays, setDeadDays] = useState('30');
  const [choices, setChoices] = useState<Choices | null>(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState('');
  const live = view === 'current-stock' || view === 'availability';
  useEffect(() => {
    const request = new AbortController();
    setFailed(false);
    fetch('/api/insights/stock-analysis/summary', { cache: 'no-store', signal: request.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const json = await response.json();
        if (!request.signal.aborted) setChoices(json);
      })
      .catch(() => {
        if (!request.signal.aborted) setFailed(true);
      });
    return () => request.abort();
  }, [refresh]);

  const query = new URLSearchParams({ competitor_id: competitorId });
  if (brand) query.set('brand_filter', brand);
  if (!live) {
    query.set('start_date', startDate);
    query.set('end_date', endDate);
  }
  if (view === 'turnover') query.set('dead_stock_days', deadDays);
  const invalid = !live && (!startDate || !endDate || startDate > endDate || endDate > today);
  const first = choices?.summary.firstChange;
  const last = choices?.summary.lastChange;
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Filter className="h-4 w-4" />
            Analysis Filters
          </CardTitle>
          <Button size="sm" variant="outline" onClick={() => setRefresh(refresh + 1)}>
            <RotateCw className="mr-2 h-4 w-4" />
            Refresh
          </Button>
        </CardHeader>
        <CardContent>
          <div className="grid gap-3 text-sm font-medium sm:grid-cols-2 lg:grid-cols-4">
            <label>
              Competitor
              <select
                className={field}
                value={competitorId}
                onChange={(event) => setCompetitor(event.target.value)}
              >
                <option value="all">All Competitors</option>
                {(choices?.competitors ?? competitors).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Brand Filter
              <select className={field} value={brand} onChange={(event) => setBrand(event.target.value)}>
                <option value="">All Brands</option>
                {choices?.brands.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            {!live && (
              <>
                <label>
                  Start Date
                  <input
                    className={field}
                    type="date"
                    value={startDate}
                    max={today}
                    onChange={(event) => setStart(event.target.value)}
                  />
                </label>
                <label>
                  End Date
                  <input
                    className={field}
                    type="date"
                    value={endDate}
                    max={today}
                    onChange={(event) => setEnd(event.target.value)}
                  />
                </label>
              </>
            )}
            {view === 'turnover' && (
              <label>
                Dead stock threshold
                <select
                  className={field}
                  value={deadDays}
                  onChange={(event) => setDeadDays(event.target.value)}
                >
                  {[7, 14, 30, 60, 90].map((days) => (
                    <option key={days} value={days}>
                      {days} days
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {failed && (
            <p role="alert" className="mt-3 text-sm text-red-600">
              Could not load filter options. Refresh to try again.
            </p>
          )}
          {first && last && (
            <p className="mt-3 text-xs text-muted-foreground">
              Recorded stock changes across all active competitors: {swedishDate.format(new Date(first))} –{' '}
              {swedishDate.format(new Date(last))} (Stockholm).
            </p>
          )}
        </CardContent>
      </Card>
      <Tabs
        value={view}
        onValueChange={(tab) => {
          setView(tab as View);
          setSelected('');
        }}
      >
        <TabsList className="grid h-auto w-full grid-cols-2 gap-1 sm:grid-cols-3 lg:grid-cols-6">
          {modules.map(({ id, title, icon: Icon }) => (
            <TabsTrigger key={id} value={id}>
              <Icon className="mr-2 h-4 w-4" />
              {title}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={view} className="space-y-4 pt-2">
          <p className="text-sm leading-6 text-muted-foreground">
            {live
              ? 'Each listing is a product at one competitor. Stock reflects the last recorded change. Lead times include back orders and upcoming items. Unknown availability is counted separately. Prices require verification within 72 hours.'
              : view === 'turnover'
                ? 'Turnover is measured declines divided by average measured quantity in the period, per listing. Dead stock requires sufficient history at period end. Fast movers exceed 10 units per day, medium movers exceed 3.'
                : 'Estimated sales use recorded drops between two known stock quantities. They can include adjustments or transfers. Value uses each competitor’s last recorded SEK price at the time of the decline. Daily averages include all selected days.'}
            {view === 'price-ranges' && ' Products can appear in more than one price range.'}
          </p>
          {invalid ? (
            <p role="alert" className="rounded-md border p-4 text-red-700">
              Choose a valid date range through today.
            </p>
          ) : (
            <StockReport
              key={view + query.toString() + ':' + refresh}
              view={view}
              query={query.toString()}
              onBrand={view === 'brands' || view === 'availability' ? setSelected : undefined}
            />
          )}
        </TabsContent>
      </Tabs>
      {selected && view === 'brands' && (
        <BrandProductsModal
          isOpen
          onClose={() => setSelected('')}
          brandName={selected}
          filters={{ competitorId, startDate, endDate }}
        />
      )}
      {selected && view === 'availability' && (
        <BrandStockModal
          isOpen
          onClose={() => setSelected('')}
          brand={selected}
          competitorId={competitorId}
        />
      )}
    </div>
  );
}
