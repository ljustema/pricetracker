-- Match the existing resolve_competitor_product fallback for new catalogue
-- rows. Keep this non-unique: several variants can share a normalized SKU.
-- On a live installation build the index CONCURRENTLY before applying
-- this idempotent migration, so writes continue during the index build.
CREATE INDEX IF NOT EXISTS idx_products_user_brand_normalized_sku
  ON public.products (user_id, brand_id, public.normalize_sku_for_matching(sku));
