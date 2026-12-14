BEGIN;
CREATE TYPE public.pt AS (x INTEGER, y INTEGER);
CREATE TABLE public.points OF public.pt (
  x WITH OPTIONS CONSTRAINT points_x_not_null NOT NULL DEFAULT 0,
  y WITH OPTIONS CONSTRAINT points_y_not_null NOT NULL,
  CONSTRAINT points_pkey PRIMARY KEY (x, y)
);
COMMIT;
