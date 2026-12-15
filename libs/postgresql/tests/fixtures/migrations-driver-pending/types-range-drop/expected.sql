-- WARNING: Dropping table public.booking removes all its data.
BEGIN;
DROP TABLE public.booking;
DROP TYPE public.spans;
DROP TYPE public.plain;
COMMIT;
