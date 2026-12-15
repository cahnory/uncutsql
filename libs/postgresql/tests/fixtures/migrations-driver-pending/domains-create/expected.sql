BEGIN;
CREATE TYPE public.mood AS ENUM ('sad', 'ok');
CREATE DOMAIN public.feeling AS public.mood DEFAULT 'ok';
CREATE DOMAIN public.positive AS INTEGER CONSTRAINT positive_only CHECK (value > 0);
CREATE DOMAIN public.small_positive AS public.positive DEFAULT 1 CONSTRAINT small_positive_not_null NOT NULL CONSTRAINT small_positive_check CHECK (value < 100);
CREATE TABLE public.reading (
  id INTEGER CONSTRAINT reading_pkey PRIMARY KEY CONSTRAINT reading_id_not_null NOT NULL,
  amount public.small_positive,
  feel public.feeling
);
COMMIT;
