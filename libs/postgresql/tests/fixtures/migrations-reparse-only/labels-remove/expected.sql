-- WARNING: Dropping table public.gone removes all its data.
BEGIN;
DROP TABLE public.gone;
SECURITY LABEL FOR 'dummy' ON TABLE public.t IS NULL;
COMMIT;