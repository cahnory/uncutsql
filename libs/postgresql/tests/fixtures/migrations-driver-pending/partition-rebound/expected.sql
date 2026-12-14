-- WARNING: Attaching public.events_old to public.events FOR VALUES FROM ('2025-01-01') TO ('2026-07-01'): PostgreSQL scans the table (and the parent's default partition) and the migration fails if a row is outside the bound.
-- WARNING: Attaching public.events_new to public.events FOR VALUES FROM ('2026-07-01') TO ('2027-01-01'): PostgreSQL scans the table (and the parent's default partition) and the migration fails if a row is outside the bound.
BEGIN;
ALTER TABLE public.events DETACH PARTITION public.events_old;
ALTER TABLE public.events DETACH PARTITION public.events_new;
ALTER TABLE public.events ATTACH PARTITION public.events_old FOR VALUES FROM ('2025-01-01') TO ('2026-07-01');
ALTER TABLE public.events ATTACH PARTITION public.events_new FOR VALUES FROM ('2026-07-01') TO ('2027-01-01');
COMMIT;
