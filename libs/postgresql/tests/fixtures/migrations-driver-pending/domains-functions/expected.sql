BEGIN;
CREATE DOMAIN public.positive AS INTEGER;
CREATE FUNCTION public.is_positive(a INTEGER) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$SELECT a > 0$$;
ALTER DOMAIN public.positive ADD CONSTRAINT positive_only CHECK (public.is_positive(value));
ALTER DOMAIN public.positive ADD CONSTRAINT positive_check CHECK (value < 100);
ALTER DOMAIN public.kept ADD CONSTRAINT kept_positive CHECK (public.is_positive(value));
CREATE FUNCTION public.one() RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$SELECT 1$$;
ALTER DOMAIN public.positive SET DEFAULT public.one();
CREATE TABLE public.item (
  id INTEGER CONSTRAINT item_pkey PRIMARY KEY CONSTRAINT item_id_not_null NOT NULL,
  qty public.positive
);
COMMIT;
