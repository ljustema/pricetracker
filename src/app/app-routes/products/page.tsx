import { Metadata } from "next";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth/options";
import { redirect } from "next/navigation";
import { ensureUUID } from '@/lib/utils/uuid';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import ProductsClientWrapper from "./products-client-wrapper";

// Keep metadata export in the actual page file
export const metadata: Metadata = {
  title: "Products | PriceTracker",
  description: "Manage your products and track competitor prices",
};

export default async function ProductsPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/auth-routes/login");

  const userId = ensureUUID(session.user.id);
  const supabase = createSupabaseAdminClient();

  const [competition, brandData, suppliers] = await Promise.all([
    supabase.from('competitors').select('*').eq('user_id', userId).order('name'),
    supabase.from('brands').select('name, id').eq('user_id', userId).eq('is_active', true).order('name'),
    supabase.from('suppliers').select('id, name').eq('user_id', userId).eq('is_active', true).order('name'),
  ]);
  for (const result of [competition, brandData, suppliers]) {
    if (result.error) console.error("Error loading product filters:", result.error.message);
  }

  return (
    <ProductsClientWrapper
      initialCompetitors={competition.data || []}
      initialBrands={brandData.data || []}
      initialSuppliers={suppliers.data || []}
    />
  );
}
