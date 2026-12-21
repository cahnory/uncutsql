-- WARNING: Dropping column public.t.a removes its data.
-- WARNING: Dropping table public.gone removes all its data.
BEGIN;
ALTER PUBLICATION p DROP TABLE public.t;
DROP TABLE public.gone;
ALTER TABLE public.t DROP COLUMN a;
ALTER TABLE public.t ADD COLUMN c TEXT;
CREATE TABLE public.kept (
  id INTEGER CONSTRAINT kept_pkey PRIMARY KEY CONSTRAINT kept_id_not_null NOT NULL
);
ALTER PUBLICATION p ADD TABLE public.kept, public.t (id, c);
COMMIT;
