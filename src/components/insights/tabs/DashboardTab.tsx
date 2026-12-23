'use client';

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { formatCurrency } from '@/lib/utils/format';
import { StockBadgeCompact } from '@/components/ui/stock-badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

// Simple SVG icons
const ProductIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6 text-indigo-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
  </svg>
);

const CompetitorIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6 text-indigo-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" />
  </svg>
);

const BrandIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6 text-indigo-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 4v12l-4-2-4 2V4M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
  </svg>
);

// Define types for KPIs and activity data
interface DashboardKPIs {
  productsCount: number;
  competitorsCount: number;
  brandsCount: number;
}

interface Product {
  id: string;
  name: string;
  brand: string | null;
  brands: { name: string | null };
  our_retail_price: number;
  currency_code: string | null;
  created_at: string;
}

interface Activity {
  id: string;
  product_id: string;
  products: { name: string };
  changed_at: string;
}

interface PriceChange extends Activity {
  price_change_percentage: number;
  currency_code: string | null;
}

interface DashboardActivity {
  latestCompetitorPriceChanges: (PriceChange & {
    competitors: { name: string };
    old_competitor_price: number;
    new_competitor_price: number;
  })[];
  latestOurRetailPriceChanges: (PriceChange & {
    integrations: { name: string };
    old_our_retail_price: number;
    new_our_retail_price: number;
  })[];
  latestProducts: Product[];
  latestStockChanges: (Activity & {
    competitors: { name: string };
    old_stock_quantity: number;
    new_stock_quantity: number;
    new_stock_status: string | null;
    stock_change_quantity: number;
  })[];
  latestSupplierPriceChanges: (PriceChange & {
    suppliers: { name: string };
    old_supplier_price: number;
    new_supplier_price: number;
  })[];
  latestOurWholesalePriceChanges: (PriceChange & {
    integrations: { name: string };
    old_our_wholesale_price: number;
    new_our_wholesale_price: number;
  })[];
}

function ActivityCard<T extends { id: string }>({ title, empty, rows, children }: {
  title: string;
  empty: string;
  rows: T[];
  children: (row: T) => React.ReactNode;
}) {
  const render = (row: T) => <div key={row.id} className="border-b pb-3 last:border-0">{children(row)}</div>;
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle>{title}</CardTitle>
          {rows.length > 5 && (
            <Dialog>
              <DialogTrigger asChild><Button variant="outline" size="sm">See more</Button></DialogTrigger>
              <DialogContent className="w-[94vw] sm:w-[70vw] !max-w-3xl max-h-[85vh]">
                <DialogHeader>
                  <DialogTitle>{title}</DialogTitle>
                  <DialogDescription>Latest {rows.length} entries for our active products</DialogDescription>
                </DialogHeader>
                <div className="overflow-y-auto max-h-[60vh] space-y-3 pr-4">{rows.map(render)}</div>
              </DialogContent>
            </Dialog>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? <p className="text-center py-4 text-gray-500">{empty}</p> :
          <div className="space-y-4">{rows.slice(0, 5).map(render)}</div>}
      </CardContent>
    </Card>
  );
}

function Entry({ id, name, source, date, children }: {
  id: string; name: string; source: string; date: string; children: React.ReactNode;
}) {
  return (
    <>
      <div className="flex justify-between items-start gap-3">
        <div className="min-w-0 break-words">
          <Link href={`/app-routes/products/${id}`} className="font-medium text-indigo-600 hover:text-indigo-800 hover:underline">
            {name}
          </Link>
          <p className="text-sm text-gray-500">{source}</p>
        </div>
        <div className="text-right">{children}</div>
      </div>
      <div className="text-xs text-gray-400 mt-1">{date ? new Date(date).toLocaleString() : 'Date unavailable'}</div>
    </>
  );
}

function price(value: number, currency: string | null) {
  return currency && /^[a-z]{3}$/i.test(currency) ? formatCurrency(value, currency) : value.toLocaleString();
}

function PriceEntry({ row, source, previous, current }: {
  row: PriceChange; source: string; previous: number; current: number;
}) {
  return (
    <Entry id={row.product_id} name={row.products.name} source={source} date={row.changed_at}>
      <div className={current > previous ? 'font-medium text-green-600' : 'font-medium text-red-600'}>
        {current > previous ? '+' : ''}{row.price_change_percentage.toFixed(2)}%
      </div>
      <div className="text-sm text-gray-500">{price(previous, row.currency_code)} → {price(current, row.currency_code)}</div>
    </Entry>
  );
}

function useDashboardData<T>(path: string) {
  const [data, setData] = useState<T | null>();
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/insights/dashboard/' + path, { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error('Failed to load dashboard');
        return response.json();
      })
      .then(setData)
      .catch(() => { if (!controller.signal.aborted) setData(null); });
    return () => controller.abort();
  }, [path]);
  return data;
}

const DashboardTab: React.FC = () => {
  const kpis = useDashboardData<DashboardKPIs>('kpis');
  const activity = useDashboardData<DashboardActivity>('activity?limit=50');

  return (
    <div className="space-y-6">
      {kpis === undefined ? <p>Loading dashboard data...</p> : kpis === null ? (
        <p role="alert">Could not load catalog totals.</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Our Products</CardTitle>
              <div className="bg-indigo-50 p-2 rounded-full">
                <ProductIcon />
              </div>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{kpis.productsCount.toLocaleString()}</div>
              <p className="text-xs text-muted-foreground">
                Active products with our retail price
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Active Competitors</CardTitle>
              <div className="bg-indigo-50 p-2 rounded-full">
                <CompetitorIcon />
              </div>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{kpis.competitorsCount.toLocaleString()}</div>
              <p className="text-xs text-muted-foreground">
                Competitors you're tracking
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Active Brands</CardTitle>
              <div className="bg-indigo-50 p-2 rounded-full">
                <BrandIcon />
              </div>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{kpis.brandsCount.toLocaleString()}</div>
              <p className="text-xs text-muted-foreground">
                Active brands with our products
              </p>
            </CardContent>
          </Card>
        </div>
      )}
      {activity === undefined ? <p>Loading recent activity...</p> : activity === null ? (
        <p role="alert">Could not load recent activity.</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <ActivityCard title="Recent Competitor Price Changes" empty="No recent competitor price changes"
            rows={activity.latestCompetitorPriceChanges}>
            {row => <PriceEntry row={row} source={row.competitors.name}
              previous={row.old_competitor_price} current={row.new_competitor_price} />}
          </ActivityCard>
          <ActivityCard title="Recent Retail Price Changes" empty="No recent retail price changes"
            rows={activity.latestOurRetailPriceChanges}>
            {row => <PriceEntry row={row} source={row.integrations.name}
              previous={row.old_our_retail_price} current={row.new_our_retail_price} />}
          </ActivityCard>
          <ActivityCard title="Recent Supplier Price Changes" empty="No recent supplier price changes"
            rows={activity.latestSupplierPriceChanges}>
            {row => <PriceEntry row={row} source={row.suppliers.name}
              previous={row.old_supplier_price} current={row.new_supplier_price} />}
          </ActivityCard>
          <ActivityCard title="Recent Wholesale Price Changes" empty="No recent wholesale price changes"
            rows={activity.latestOurWholesalePriceChanges}>
            {row => <PriceEntry row={row} source={row.integrations.name}
              previous={row.old_our_wholesale_price} current={row.new_our_wholesale_price} />}
          </ActivityCard>
          <ActivityCard title="Recently Added Products" empty="No recently added products" rows={activity.latestProducts}>
            {row => (
              <Entry id={row.id} name={row.name} source={row.brands.name || row.brand || 'No brand'} date={row.created_at}>
                {price(row.our_retail_price, row.currency_code)}
              </Entry>
            )}
          </ActivityCard>
          <ActivityCard title="Recent Stock Changes" empty="No recent competitor stock quantity changes"
            rows={activity.latestStockChanges}>
            {row => (
              <Entry id={row.product_id} name={row.products.name} source={row.competitors.name} date={row.changed_at}>
                <StockBadgeCompact stockQuantity={row.new_stock_quantity} stockStatus={row.new_stock_status} />
                <div className={row.stock_change_quantity > 0 ? 'text-green-600' : 'text-red-600'}>
                  {row.stock_change_quantity > 0 ? '+' : ''}{row.stock_change_quantity}
                </div>
                <div className="text-sm text-gray-500">{row.old_stock_quantity} → {row.new_stock_quantity}</div>
              </Entry>
            )}
          </ActivityCard>
        </div>
      )}
    </div>
  );
};

export default DashboardTab;
