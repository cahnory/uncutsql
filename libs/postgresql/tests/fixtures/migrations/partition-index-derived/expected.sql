BEGIN;
CREATE INDEX events_note ON public.events (note);
COMMIT;
