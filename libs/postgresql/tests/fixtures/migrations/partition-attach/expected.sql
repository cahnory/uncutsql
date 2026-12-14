-- WARNING: Attaching public.events_2026 to public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01'): PostgreSQL scans the table (and the parent's default partition) and the migration fails if a row is outside the bound.
BEGIN;
ALTER TABLE public.events_2026 RENAME CONSTRAINT events_2026_id_not_null TO events_id_not_null;
ALTER TABLE public.events_2026 RENAME CONSTRAINT events_2026_happened_not_null TO events_happened_not_null;
ALTER TABLE public.events ATTACH PARTITION public.events_2026 FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
COMMIT;
