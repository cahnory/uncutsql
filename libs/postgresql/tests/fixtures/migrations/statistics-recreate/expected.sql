-- WARNING: Dropping column public.t.d removes its data.
BEGIN;
DROP STATISTICS public.st_column;
DROP STATISTICS public.st_expr;
DROP STATISTICS public.st_gone;
DROP STATISTICS public.st_kinds;
DROP STATISTICS public.st_moved;
DROP STATISTICS public.st_terms;
ALTER TABLE public.t DROP COLUMN d;
CREATE STATISTICS public.st_column ON a, c FROM public.t;
ALTER STATISTICS public.st_column SET STATISTICS 50;
CREATE STATISTICS public.st_expr ON a, (b - c) FROM public.t;
CREATE STATISTICS public.st_kinds (dependencies) ON a, b FROM public.t;
CREATE STATISTICS public.st_moved ON a, b FROM public.u;
CREATE STATISTICS public.st_terms ON a, b, c FROM public.t;
COMMIT;
