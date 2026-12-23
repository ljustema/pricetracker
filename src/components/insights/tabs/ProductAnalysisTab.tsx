'use client';

import React, { useState, useEffect } from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { formatCurrency, formatPercentage, formatNumber, formatDate } from '@/lib/utils/format';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell
} from 'recharts';

// Types for product analysis data
interface ProductTrend {
  product_id: string;
  product_name: string;
  competitor_name: string;
  currency_code: string;
  total_changes: number;
  total_percentage_change: number;
  avg_percentage_change: number;
  competitor_count: number;
  first_price: number;
  last_price: number;
  overall_change_percentage: number;
  last_changed_at: string;
}

interface ProductSensitivity {
  product_id: string;
  product_name: string;
  currency_code: string;
  our_price: number | null;
  count: number;
}

interface ProductMatchingStatus {
  total_products: number;
  matched_products: number;
  unmatched_products: number;
  matching_percentage: number;
  brand_matching: {
    brand_id: string | null;
    brand_name: string;
    total_products: number;
    matched_products: number;
    unmatched_products: number;
    matching_percentage: number;
  }[];
}

// Custom tooltip for trends chart
const TrendsTooltip = ({ active, payload }: { active?: boolean; payload?: Array<{ payload: ProductTrend }> }) => {
  if (active && payload && payload.length) {
    const data = payload[0].payload;
    return (
      <div className="bg-white p-3 border border-gray-200 shadow-sm rounded-md">
        <p className="font-medium">{data.product_name}</p>
        <p className="text-sm">
          {data.competitor_name} · Net Change: <span className={data.overall_change_percentage > 0 ? 'text-red-500' : 'text-green-500'}>
            {formatPercentage(data.overall_change_percentage)}
          </span>
        </p>
        <p className="text-sm">
          First Price: {formatCurrency(data.first_price, data.currency_code)}
        </p>
        <p className="text-sm">
          Last Price: {formatCurrency(data.last_price, data.currency_code)}
        </p>
        <p className="text-sm">
          Changes at this store: {formatNumber(data.total_changes)}
        </p>
        <p className="text-sm">
          Last Changed: {formatDate(new Date(data.last_changed_at))}
        </p>
      </div>
    );
  }
  return null;
};

// Custom tooltip for sensitivity chart
const SensitivityTooltip = ({ active, payload }: { active?: boolean; payload?: Array<{ payload: ProductSensitivity }> }) => {
  if (active && payload && payload.length) {
    const data = payload[0].payload;
    return (
      <div className="bg-white p-3 border border-gray-200 shadow-sm rounded-md">
        <p className="font-medium">{data.product_name}</p>
        <p className="text-sm">
          Price Changes: {formatNumber(data.count)}
        </p>
        {data.our_price != null && (
          <p className="text-sm">
            Our Price: {formatCurrency(data.our_price, data.currency_code)}
          </p>
        )}
      </div>
    );
  }
  return null;
};

function axisLabel(name: string) {
  return name?.length > 20 ? name.slice(0, 19) + '…' : name;
}

const MATCHING_COLORS = ['#10b981', '#ef4444'];

function exportBrands(rows: ProductMatchingStatus['brand_matching']) {
  const csv = [
    'Brand,Our Products,Matched,Unmatched,Matched %',
    ...rows.map(row => {
      const brand = row.brand_name.replace(/[\r\n]+/g, ' ').replace(/^(?=\s*[=+@-])/, "'").replace(/"/g, '""');
      return ['"' + brand + '"', row.total_products, row.matched_products, row.unmatched_products,
        row.matching_percentage].join(',');
    }),
  ].join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  link.download = 'product-matching-by-brand.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

type PriceReport = { days: number; trends: ProductTrend[]; products: ProductSensitivity[] };

const ProductAnalysisTab: React.FC = () => {
  const [prices, setPrices] = useState<PriceReport | null>();
  const [matchingStatusData, setMatchingStatusData] = useState<ProductMatchingStatus | null>();

  useEffect(() => {
    const controller = new AbortController();
    async function load<T>(path: string, setData: (data: T | null) => void) {
      try {
        const response = await fetch('/api/insights/products/' + path, { signal: controller.signal });
        if (!response.ok) throw new Error('Failed to load report');
        setData(await response.json());
      } catch {
        if (!controller.signal.aborted) setData(null);
      }
    }
    void load<PriceReport>('trends?days=30&limit=10', setPrices);
    void load<ProductMatchingStatus>('matching-status', setMatchingStatusData);
    return () => controller.abort();
  }, []);

  if (prices === undefined && matchingStatusData === undefined) {
    return <div className="text-center py-8">Loading product analysis data...</div>;
  }

  const topBrands = matchingStatusData?.brand_matching
    .filter(brand => brand.brand_id && brand.total_products >= 3).slice(0, 10) ?? [];

  const matchingStatusPieData = matchingStatusData ? [
    { name: 'Matched Products', value: matchingStatusData.matched_products },
    { name: 'Unmatched Products', value: matchingStatusData.unmatched_products }
  ] : [];

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-6">
        {/* Price Trends Card */}
        <Card>
          <CardHeader>
            <CardTitle>Product Price Trends</CardTitle>
            <CardDescription>
              Largest net price changes for our products over {prices?.days || 30} days.
              Each product shows the competitor with the largest change between its first and last prices.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!prices || prices.trends.length === 0 ? (
              <div className="text-center py-8 text-gray-500">
                <p>{prices === undefined ? 'Loading...' : prices === null ? 'Could not load price trends.' : 'No net competitor price changes in this period.'}</p>
              </div>
            ) : (
              <div className="h-80">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={prices.trends}
                    margin={{ top: 20, right: 30, left: 20, bottom: 60 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis
                      dataKey="product_name"
                      tickFormatter={axisLabel}
                      angle={-45}
                      textAnchor="end"
                      height={70}
                    />
                    <YAxis
                      tickFormatter={(value) => `${value}%`}
                      domain={[(min: number) => Math.min(min, 0), (max: number) => Math.max(max, 0)]}
                    />
                    <Tooltip content={<TrendsTooltip />} />
                    <Legend />
                    <Bar
                      dataKey="overall_change_percentage"
                      name="Net Price Change (%)"
                      fill="#8884d8"
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Price Sensitivity Card */}
        <Card>
          <CardHeader>
            <CardTitle>Product Price Change Frequency</CardTitle>
            <CardDescription>
              Our products with the most competitor price changes in the last {prices?.days || 30} days, across all active competitors
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!prices || prices.products.length === 0 ? (
              <div className="text-center py-8 text-gray-500">
                <p>{prices === undefined ? 'Loading...' : prices === null ? 'Could not load price changes.' : 'No competitor price changes in this period.'}</p>
              </div>
            ) : (
              <div className="h-80">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={prices.products}
                    margin={{ top: 20, right: 30, left: 20, bottom: 60 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis
                      dataKey="product_name"
                      tickFormatter={axisLabel}
                      angle={-45}
                      textAnchor="end"
                      height={70}
                    />
                    <YAxis allowDecimals={false} />
                    <Tooltip content={<SensitivityTooltip />} />
                    <Legend />
                    <Bar
                      dataKey="count"
                      name="Price Changes"
                      fill="#8884d8"
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Matching Status Card */}
        <Card>
          <CardHeader>
            <div className="flex flex-wrap justify-between gap-2">
              <CardTitle>Product Matching Status</CardTitle>
              {matchingStatusData && matchingStatusData.brand_matching.length > 0 && (
                <Button variant="outline" size="sm" onClick={() => exportBrands(matchingStatusData.brand_matching)}>
                  Export all brands (CSV)
                </Button>
              )}
            </div>
            <CardDescription>
              A match requires a price verified in the last 72 hours at an active competitor.
              Only active products with our own retail price are included.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!matchingStatusData ? (
              <div className="text-center py-8 text-gray-500">
                <p>{matchingStatusData === undefined ? 'Loading...' : 'Could not load matching status.'}</p>
              </div>
            ) : (
              <div className="space-y-8">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <Card>
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm font-medium">Our Products</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="text-2xl font-bold">{formatNumber(matchingStatusData.total_products)}</div>
                    </CardContent>
                  </Card>
                  <Card>
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm font-medium">Matched Products</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="text-2xl font-bold text-green-600">{formatNumber(matchingStatusData.matched_products)}</div>
                    </CardContent>
                  </Card>
                  <Card>
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm font-medium">Unmatched Products</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="text-2xl font-bold text-red-600">{formatNumber(matchingStatusData.unmatched_products)}</div>
                    </CardContent>
                  </Card>
                </div>

                {matchingStatusData.total_products > 0 ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                    <div className="h-80">
                      <ResponsiveContainer width="100%" height="100%">
                        <PieChart>
                          <Pie
                            data={matchingStatusPieData}
                            cx="50%"
                            cy="50%"
                            labelLine={false}
                            outerRadius={80}
                            fill="#8884d8"
                            dataKey="value"
                            nameKey="name"
                            label={({ percent }) => formatPercentage(percent * 100, 1)}
                          >
                            {matchingStatusPieData.map((entry, index) => (
                              <Cell key={`cell-${index}`} fill={MATCHING_COLORS[index % MATCHING_COLORS.length]} />
                            ))}
                          </Pie>
                          <Tooltip />
                          <Legend />
                        </PieChart>
                      </ResponsiveContainer>
                    </div>

                    <div className="h-80">
                      <p className="text-sm text-muted-foreground">Top 10 brands by match rate, with at least 3 products</p>
                      {topBrands.length > 0 ? (
                        <ResponsiveContainer width="100%" height="95%">
                          <BarChart
                            data={topBrands}
                            margin={{ top: 20, right: 30, left: 20, bottom: 60 }}
                          >
                            <CartesianGrid strokeDasharray="3 3" />
                            <XAxis
                              dataKey="brand_name"
                              tickFormatter={axisLabel}
                              angle={-45}
                              textAnchor="end"
                              height={70}
                            />
                            <YAxis
                              tickFormatter={(value) => `${value}%`}
                              domain={[0, 100]}
                            />
                            <Tooltip />
                            <Legend />
                            <Bar
                              dataKey="matching_percentage"
                              name="Matching %"
                              fill="#8884d8"
                            />
                          </BarChart>
                        </ResponsiveContainer>
                      ) : <p>No brands with at least 3 products.</p>}
                    </div>
                  </div>
                ) : <p>No active products with a retail price.</p>}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

export default ProductAnalysisTab;
