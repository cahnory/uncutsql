BEGIN;
CREATE TYPE public.nothing AS ();
CREATE TYPE public.pt AS (x INTEGER, y INTEGER);
CREATE TYPE public.a_seg AS (a public.pt, b public.pt);
CREATE TABLE public.shape (
  id INTEGER CONSTRAINT shape_pkey PRIMARY KEY CONSTRAINT shape_id_not_null NOT NULL,
  p public.pt,
  s public.a_seg
);
COMMIT;
