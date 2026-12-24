-- WARNING: Function public.bucket(integer) is dropped and created: its owner and privileges are written again as the schema files declare them
BEGIN;
DROP STATISTICS public.st_fn;
DROP FUNCTION public.bucket(INTEGER) RESTRICT;
CREATE FUNCTION public.bucket(n INTEGER) RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$ SELECT n / 10 $$;
CREATE STATISTICS public.st_fn ON b, public.bucket(a) FROM public.t;
ALTER STATISTICS public.st_fn SET STATISTICS 30;
COMMIT;
