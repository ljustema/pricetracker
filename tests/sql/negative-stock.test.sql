CREATE TABLE public.stock_changes_competitors(
  id int primary key, raw_stock_data jsonb, new_stock_status text, new_stock_quantity int
);
INSERT INTO stock_changes_competitors VALUES
  (1,'{"original_status":"Slut i lager. Finns hos leverantör"}','in_stock',null),
  (2,'{"original_status":"I lager"}','in_stock',null),
  (3,'{"original_status":"Ej i lager"}','in_stock',2),
  (4,'{"original_status":"Slut i lager"}','discontinued',null);
\ir ../../supabase/migrations/20261223143500_negative_stock_status.sql
DO $test$
BEGIN
 IF standardize_stock_status(' EJ I LAGER ') IS DISTINCT FROM 'out_of_stock'
 OR standardize_stock_status('Inte i lager') IS DISTINCT FROM 'out_of_stock'
 OR standardize_stock_status('Slut i lager. Begränsat antal hos leverantör') IS DISTINCT FROM 'out_of_stock'
 OR standardize_stock_status('I lager') IS DISTINCT FROM 'in_stock'
 OR standardize_stock_status('Leverans 2-7 dagar') IS DISTINCT FROM 'back_order'
 OR standardize_stock_status('0 st') IS DISTINCT FROM 'out_of_stock'
 OR standardize_stock_status(NULL) IS DISTINCT FROM 'unknown'
 OR (SELECT array_agg(new_stock_status ORDER BY id) FROM stock_changes_competitors)
     IS DISTINCT FROM ARRAY['out_of_stock','in_stock','in_stock','discontinued']
 THEN RAISE EXCEPTION 'Stock status classification failed'; END IF;
END $test$;
