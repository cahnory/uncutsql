BEGIN;
ALTER FUNCTION public.a() RESET work_mem SET search_path TO public, pg_temp SET statement_timeout TO 10;
ALTER FUNCTION public.b() RESET ALL;
ALTER FUNCTION public.c() SET search_path TO public;
COMMIT;
