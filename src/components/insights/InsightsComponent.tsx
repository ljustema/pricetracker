'use client';

import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import InsightsHeader from './InsightsHeader';
import {
  DashboardTab, CompetitorAnalysisTab, ProductAnalysisTab, BrandAnalysisTab,
  MarginAnalysisTab, StockAnalysisTab,
} from './tabs';

const tabs = [
  ['dashboard', 'Dashboard'],
  ['stock', 'Stock Analysis'],
  ['competitors', 'Competitor Analysis'],
  ['products', 'Product Analysis'],
  ['brands', 'Brand Analysis'],
  ['margins', 'Margin Analysis'],
] as const;

export default function InsightsComponent({ competitors }: { competitors: Array<{ id: string; name: string }> }) {
  const params = useSearchParams();
  const active = tabs.find(([key]) => key === params.get('tab'))?.[0] ?? 'dashboard';
  const [revision, setRevision] = useState(0);

  function chooseTab(tab: string) {
    const url = new URL(window.location.href);
    if (tab === 'dashboard') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }

  return (
    <>
      <InsightsHeader onRefresh={() => setRevision(n => n + 1)} />
      <Tabs value={active} onValueChange={chooseTab} activationMode="manual" className="min-w-0">
        <TabsList aria-label="Insights" className="mb-5 grid h-auto w-full grid-cols-2 gap-1 sm:grid-cols-3 xl:grid-cols-6">
          {tabs.map(([key, label]) => (
            <TabsTrigger key={key} value={key} className="min-h-10 whitespace-normal px-1 text-center text-xs sm:text-sm">
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        <div key={revision}>
          <TabsContent value="dashboard"><DashboardTab /></TabsContent>
          <TabsContent value="stock"><StockAnalysisTab competitors={competitors} /></TabsContent>
          <TabsContent value="competitors"><CompetitorAnalysisTab /></TabsContent>
          <TabsContent value="products"><ProductAnalysisTab /></TabsContent>
          <TabsContent value="brands"><BrandAnalysisTab /></TabsContent>
          <TabsContent value="margins"><MarginAnalysisTab /></TabsContent>
        </div>
      </Tabs>
    </>
  );
}
