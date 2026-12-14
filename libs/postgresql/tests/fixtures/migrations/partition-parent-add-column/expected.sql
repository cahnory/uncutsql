BEGIN;
ALTER TABLE public.events ADD COLUMN note TEXT DEFAULT 'none';
ALTER TABLE public.events ADD CONSTRAINT events_id_positive CHECK (id > 0);
COMMIT;
