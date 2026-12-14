BEGIN;
ALTER TABLE public.events DETACH PARTITION public.events_2026;
ALTER TABLE public.events_2026 RENAME CONSTRAINT events_id_not_null TO events_2026_id_not_null;
ALTER TABLE public.events_2026 RENAME CONSTRAINT events_happened_not_null TO events_2026_happened_not_null;
COMMIT;
