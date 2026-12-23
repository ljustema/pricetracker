-- Extend the previous readiness fixture with the export columns.
ALTER TABLE public.competitors ADD COLUMN name varchar(255);
ALTER TABLE public.competitor_price_observations ADD COLUMN product_id uuid;
ALTER TABLE public.competitor_price_observations ADD PRIMARY KEY (user_id, product_id, competitor_id);
ALTER TABLE public.products
  ADD COLUMN id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ADD COLUMN name varchar(255), ADD COLUMN sku text, ADD COLUMN ean text, ADD COLUMN brand_id uuid,
  ADD COLUMN our_retail_price numeric(10,2), ADD COLUMN is_active boolean DEFAULT true, ADD COLUMN currency_code text;
CREATE TABLE public.brands(id uuid PRIMARY KEY, user_id uuid, name varchar(255));
GRANT SELECT ON public.brands TO service_role;
CREATE FUNCTION public.get_user_primary_currency(uuid) RETURNS text LANGUAGE sql AS $$SELECT 'SEK'::text$$;
