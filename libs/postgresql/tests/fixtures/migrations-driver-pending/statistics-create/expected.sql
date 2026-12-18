BEGIN;
CREATE FUNCTION public.bucket(n INTEGER) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$ SELECT n / 10 $$;
CREATE TABLE public.u (
  x INTEGER,
  y INTEGER
);
CREATE STATISTICS public.st_ab ON a, b FROM public.t;
ALTER STATISTICS public.st_ab SET STATISTICS 500;
ALTER STATISTICS public.st_ab OWNER TO pg_read_all_data;
CREATE STATISTICS public.st_expr (ndistinct, mcv) ON a, (b + 1), lower(c) FROM public.t;
CREATE STATISTICS public.st_fn ON y, public.bucket(x) FROM public.u;
COMMIT;
