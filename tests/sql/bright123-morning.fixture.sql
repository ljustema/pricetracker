-- Extend the disposable morning fixture with the worker's service role and
-- previously omitted source/scheduling fields. Real service_role bypasses RLS.
ALTER ROLE service_role BYPASSRLS;
ALTER TABLE public.scrapers ADD COLUMN url text, ADD COLUMN next_run_time timestamptz;
