BEGIN;
CREATE TYPE public.pat AS RANGE (SUBTYPE = TEXT, SUBTYPE_OPCLASS = text_pattern_ops, COLLATION = "C");
CREATE TYPE public.plain AS RANGE (SUBTYPE = INTEGER);
CREATE TYPE public.pt AS (x INTEGER);
CREATE TYPE public.spans AS RANGE (SUBTYPE = DOUBLE PRECISION, SUBTYPE_DIFF = pg_catalog.float8mi, MULTIRANGE_TYPE_NAME = public.span_set);
CREATE TYPE public.over_pt AS RANGE (SUBTYPE = public.pt);
CREATE TABLE public.booking (
  id INTEGER CONSTRAINT booking_pkey PRIMARY KEY CONSTRAINT booking_id_not_null NOT NULL,
  during public.plain,
  names public.pat,
  window_ public.spans,
  windows public.span_set
);
COMMIT;
