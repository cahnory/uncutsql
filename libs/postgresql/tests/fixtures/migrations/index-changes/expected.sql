BEGIN;
DROP INDEX public.event_old;
DROP INDEX public.event_at;
CREATE INDEX event_at ON public.event (at DESC NULLS LAST, kind);
CREATE UNIQUE INDEX event_kind_at ON public.event (lower(kind), at) WHERE kind IS NOT NULL;
COMMIT;
