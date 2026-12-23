import React from 'react';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth/options';
import { redirect } from 'next/navigation';
import { ensureUUID } from '@/lib/utils/uuid';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import InsightsComponent from '@/components/insights/InsightsComponent';

export const metadata = {
  title: 'Insights | PriceTracker',
  description: 'View insights about your products, competitors, and integrations',
};

export default async function InsightsPage() {
  // Get the authenticated user's session
  const session = await getServerSession(authOptions);

  // Redirect to login if not authenticated
  if (!session?.user?.id) {
    redirect('/api/auth/signin');
  }

  // Convert the NextAuth user ID to a UUID
  const userId = ensureUUID(session.user.id);
  const supabase = createSupabaseAdminClient();

  // The tabs fetch their own reports. Avoid fetching unused stock history
  // (and waiting on an expensive stock aggregation) on every page load.
  const { data } = await supabase.from('competitors')
    .select('id, name').eq('user_id', userId).eq('is_active', true).order('name');

  return (
    <div className="container mx-auto min-w-0 px-4 py-8">
      <InsightsComponent competitors={data ?? []} />
    </div>
  );
}
