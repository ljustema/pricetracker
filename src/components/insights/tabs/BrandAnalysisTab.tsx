'use client';

import React, { useState, useEffect } from 'react';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/components/ui/use-toast';
import { Filter } from 'lucide-react';
import BrandOverviewCards from '@/components/insights/brand-analysis/BrandOverviewCards';
import BrandCompetitivenessTable from '@/components/insights/brand-analysis/BrandCompetitivenessTable';
import BrandOpportunitiesSection from '@/components/insights/brand-analysis/BrandOpportunitiesSection';
import BrandPricePressureSection from '@/components/insights/brand-analysis/BrandPricePressureSection';
import BrandPriceCompetitivenessTrendChart from '@/components/insights/brand-analysis/BrandPriceCompetitivenessTrendChart';

// Types for new brand analysis data
interface BrandCompetitivenessData {
  brand_name: string;
  total_products_with_prices: number;
  products_we_are_cheapest: number;
  products_we_are_same_price: number;
  products_we_are_more_expensive: number;
  cheapest_percentage: number;
  same_price_percentage: number;
  more_expensive_percentage: number;
  avg_price_difference_when_higher: number;
  avg_price_difference_percentage_when_higher: number;
  market_dominance_percentage: number;
}

interface BrandsWithoutPricesData {
  brand_name: string;
  competitor_product_count: number;
  competitor_count: number;
  avg_competitor_price: number;
  min_competitor_price: number;
  max_competitor_price: number;
  avg_stock_level: number;
  products_in_stock: number;
  products_out_of_stock: number;
  opportunity_score: number;
}

interface CrossDockingOpportunitiesData {
  brand_name: string;
  total_products: number;
  competitor_count: number;
  avg_stock_level: number;
  products_with_low_stock: number;
  low_stock_percentage: number;
  avg_competitor_price: number;
  stock_turnover_indicator: string;
  cross_docking_suitability_score: number;
  suitability_reason: string;
}

interface TrendingBrandsData {
  brand_name: string;
  first_seen_date: string;
  days_since_first_seen: number;
  current_product_count: number;
  competitor_count: number;
  product_growth_rate: number | null;
  avg_competitor_price: number;
  price_trend: string;
  avg_stock_level: number;
  trending_score: number;
  trend_category: string;
}

interface BrandPricePressureData {
  brand_name: string;
  total_products: number;
  total_price_changes: number;
  avg_price_changes_per_product: number;
  price_change_frequency_score: number;
  avg_price_change_percentage: number;
  price_increases: number;
  price_decreases: number;
  net_price_direction: string;
  most_volatile_product_name: string;
  most_volatile_product_changes: number;
  pressure_level: string;
}

interface Competitor {
  id: string;
  name: string;
  website?: string;
}

const BrandAnalysisTab: React.FC = () => {
  // State for all analysis data
  const [competitivenessData, setCompetitivenessData] = useState<BrandCompetitivenessData[]>([]);
  const [brandsWithoutPricesData, setBrandsWithoutPricesData] = useState<BrandsWithoutPricesData[]>([]);
  const [crossDockingData, setCrossDockingData] = useState<CrossDockingOpportunitiesData[]>([]);
  const [trendingBrandsData, setTrendingBrandsData] = useState<TrendingBrandsData[]>([]);
  const [pricePressureData, setPricePressureData] = useState<BrandPricePressureData[]>([]);
  
  // Competitors state
  const [competitors, setCompetitors] = useState<Competitor[]>([]);
  const [selectedCompetitor, setSelectedCompetitor] = useState<string>('all');
  
  // Loading and error states
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { toast } = useToast();

  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = async (url: string) => {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error('Failed to fetch brand analysis data');
      return response.json();
    };
    setIsLoading(true);
    setError(null);
    const filter = selectedCompetitor === 'all' ? '' : 'competitor_id=' + encodeURIComponent(selectedCompetitor);
    const base = '/api/insights/brand-analysis/';
    Promise.all([
      load('/api/competitors'),
      load(base + 'competitiveness?' + filter),
      load(base + 'brands-without-prices?min_products=50&' + filter),
      load(base + 'price-pressure?days_back=30&' + filter)
    ]).then(([shops, prices, opportunities, pressure]) => {
      if (controller.signal.aborted) return;
      setCompetitors(shops.filter((shop: Competitor & {is_active: boolean}) => shop.is_active));
      setCompetitivenessData(prices.data);
      setBrandsWithoutPricesData(opportunities.data);
      setCrossDockingData(opportunities.docking);
      setTrendingBrandsData(opportunities.trending);
      setPricePressureData(pressure.data);
    }).catch(() => {
      if (!controller.signal.aborted) setError('Failed to fetch brand analysis data');
    }).finally(() => {
      if (!controller.signal.aborted) setIsLoading(false);
    });
    return () => controller.abort();
  }, [selectedCompetitor, retry]);

  // Products resolves canonical brand names to exact IDs. Its comparison
  // filter requires an own price, which opportunity brands do not have.
  const openProducts = (brand: string, scope: 'compared' | 'opportunity' | 'all') => {
    const params = new URLSearchParams({ brand });
    if (selectedCompetitor !== 'all') params.set('competitor', selectedCompetitor);
    if (scope === 'compared') params.set('our_products_with_competitor_prices', 'true');
    if (scope === 'opportunity') params.set('not_our_products', 'true');
    window.open('/app-routes/products?' + params, '_blank', 'noopener,noreferrer');
  };

  const handleExport = async (type: 'brands-without-prices' | 'cross-docking' | 'trending') => {
    try {
      let endpoint = '';
      let filename = '';

      switch (type) {
        case 'brands-without-prices':
          endpoint = '/api/insights/brand-analysis/brands-without-prices';
          filename = 'brand-opportunities.csv';
          break;
        case 'cross-docking':
          endpoint = '/api/insights/brand-analysis/cross-docking-opportunities';
          filename = 'cross-docking-opportunities.csv';
          break;
        case 'trending':
          endpoint = '/api/insights/brand-analysis/trending-brands';
          filename = 'trending-brands.csv';
          break;
      }

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format: 'csv', min_products: 50, days_back: 90,
          competitor_id: selectedCompetitor === 'all' ? null : selectedCompetitor
        })
      });

      if (!response.ok || !response.headers.get('content-type')?.includes('text/csv')) throw new Error('Failed to export data');

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);

      toast({
        title: "Success",
        description: "Data exported successfully",
      });
    } catch (error) {
      console.error('Export error:', error);
      toast({
        title: "Error",
        description: "Failed to export data",
        variant: "destructive",
      });
    }
  };

  const top = competitivenessData[0];
  const worst = [...competitivenessData].sort((a, b) =>
    a.market_dominance_percentage - b.market_dominance_percentage
    || b.total_products_with_prices - a.total_products_with_prices
  )[0];
  const competitivenessSummary = {
    total_brands: competitivenessData.length,
    total_products: competitivenessData.reduce((sum, brand) => sum + brand.total_products_with_prices, 0),
    top_dominance: top?.market_dominance_percentage,
    top_performing_brand: top?.brand_name,
    worst_performing_brand: worst && worst.market_dominance_percentage < 100 ? worst.brand_name : null
  };
  const opportunitySummary = { ...competitivenessSummary, opportunity_brands: brandsWithoutPricesData.length };
  const pressureSummary = {
    ...competitivenessSummary,
    brands_under_pressure: pricePressureData.filter(brand =>
      brand.pressure_level === 'Very High' || brand.pressure_level === 'High'
    ).length
  };

  return (
    <div className="space-y-6">
      {/* Keep the independent brand/date selection mounted during competitor requests. */}
      <BrandPriceCompetitivenessTrendChart
        title="Brand Price Competitiveness Trends"
        description="Historical price comparisons against all competitors for the selected brand and dates."
      />

      {/* Filter Section */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <span>Brand Analysis</span>
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-2">
                <Filter className="h-4 w-4" />
                <Select value={selectedCompetitor} onValueChange={setSelectedCompetitor} disabled={!competitors.length}>
                  <SelectTrigger className="w-48">
                    <SelectValue placeholder="Select competitor" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Competitors</SelectItem>
                    {competitors.map((competitor) => (
                      <SelectItem key={competitor.id} value={competitor.id}>
                        {competitor.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </CardTitle>
          <p className="text-sm text-gray-500">
            Prices verified in the last 72 hours. The competitor filter applies to the tables and cards below.
          </p>
        </CardHeader>
      </Card>

      {isLoading ? (
        <div className="text-center py-8" role="status">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto"></div>
          <p className="mt-2 text-sm text-gray-500">Loading brand analysis data...</p>
        </div>
      ) : error ? (
        <div className="text-center py-8" role="alert">
          <p className="text-red-600 font-medium">{error}</p>
          <Button onClick={() => setRetry(value => value + 1)} className="mt-4">
            Try Again
          </Button>
        </div>
      ) : (
        <>
          {/* Overview Cards */}
          <BrandOverviewCards
            competitivenessData={competitivenessSummary}
            opportunityData={opportunitySummary}
            pressureData={pressureSummary}
            onBrandClick={brand => openProducts(brand, 'compared')}
          />

          {/* Brand Competitiveness Table */}
          <BrandCompetitivenessTable
            data={competitivenessData}
            onBrandClick={brand => openProducts(brand, 'compared')}
          />

          {/* Brand Price Pressure Section */}
          <BrandPricePressureSection
            data={pricePressureData}
            onBrandClick={brand => openProducts(brand, 'all')}
          />

          {/* Brand Opportunities Section */}
          <BrandOpportunitiesSection
            brandsWithoutPricesData={brandsWithoutPricesData}
            crossDockingData={crossDockingData}
            trendingBrandsData={trendingBrandsData}
            onBrandClick={brand => openProducts(brand, 'opportunity')}
            onExport={handleExport}
          />
        </>
      )}
    </div>
  );
};

export default BrandAnalysisTab;
