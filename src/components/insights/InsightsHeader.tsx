'use client';

import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';

export default function InsightsHeader({ onRefresh }: { onRefresh: () => void }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function refresh() {
    if (pending) return;
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch('/api/insights/refresh-statistics', { method: 'POST' });
      const result = await response.json();
      if (response.status !== 200 || result.success !== true || !Number.isInteger(result.matched_products)) {
        throw new Error('Refresh not confirmed');
      }
      setMessage({ ok: true, text: `Updated the price trends for ${result.snapshot_day} with ${result.matched_products.toLocaleString()} matched products.` });
      onRefresh();
    } catch {
      setMessage({ ok: false, text: 'Could not confirm the update. Check your connection or sign in again and retry.' });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mb-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-bold">Insights</h1>
        <Button onClick={refresh} disabled={pending} variant="outline" aria-busy={pending}
          title="Recalculate today’s price trends and reload the current report">
          <RefreshCw className={`mr-2 h-4 w-4 ${pending ? 'animate-spin' : ''}`} aria-hidden />
          {pending ? 'Updating…' : 'Update Insights'}
        </Button>
      </div>
      {message && (
        <p role={message.ok ? 'status' : 'alert'} className={`mt-3 text-sm ${message.ok ? 'text-emerald-700' : 'text-red-700'}`}>
          {message.text}
        </p>
      )}
    </div>
  );
}
