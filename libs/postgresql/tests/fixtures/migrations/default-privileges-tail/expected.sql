-- WARNING: Dropping column public.plain.b removes its data.
-- WARNING: Dropping column public.granted.b removes its data.
-- WARNING: Dropping column public.owned.b removes its data.
BEGIN;
-- Expand
-- Fill: write the data step here.
-- public.plain.b still holds the old values.
-- public.granted.b still holds the old values.
-- public.owned.b still holds the old values.
-- Contract
ALTER TABLE public.plain DROP COLUMN b;
ALTER TABLE public.granted DROP COLUMN b;
ALTER TABLE public.owned DROP COLUMN b;
COMMIT;
