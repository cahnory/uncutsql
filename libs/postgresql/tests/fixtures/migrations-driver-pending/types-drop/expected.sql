-- WARNING: Dropping table public.shape removes all its data.
-- WARNING: Dropping table public.points removes all its data.
BEGIN;
DROP TABLE public.shape, public.points;
DROP TYPE public.a_seg;
DROP TYPE public.pt;
DROP TYPE public.opaque_one;
COMMIT;
