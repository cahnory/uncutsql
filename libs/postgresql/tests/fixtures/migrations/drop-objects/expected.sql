-- WARNING: Dropping table audit.entry removes all its data.
-- WARNING: Dropping table audit.tag removes all its data.
-- WARNING: Dropping table public.archive removes all its data.
BEGIN;
DROP VIEW audit.tagged;
DROP VIEW audit.notes;
DROP VIEW public.mixed;
DROP TABLE audit.entry, audit.tag, public.archive;
DROP SCHEMA audit;
COMMIT;
