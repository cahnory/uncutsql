BEGIN;
CREATE TABLE public.measurements (
  city INTEGER CONSTRAINT measurements_city_not_null NOT NULL,
  logged DATE CONSTRAINT measurements_logged_not_null NOT NULL,
  reading NUMERIC,
  CONSTRAINT measurements_pkey PRIMARY KEY (city, logged)
) PARTITION BY RANGE (logged);
CREATE TABLE public.sessions (
  id INTEGER CONSTRAINT sessions_id_not_null NOT NULL,
  label TEXT COLLATE "C",
  CONSTRAINT sessions_id_key UNIQUE (id, label)
) PARTITION BY HASH (id, label);
CREATE TABLE public.tags (
  name TEXT CONSTRAINT tags_name_not_null NOT NULL,
  note TEXT
) PARTITION BY LIST (lower(name));
COMMIT;
