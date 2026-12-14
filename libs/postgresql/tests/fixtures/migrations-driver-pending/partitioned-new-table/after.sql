CREATE TABLE events (
  id integer PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE measurements (
  city integer NOT NULL,
  logged date NOT NULL,
  reading numeric,
  PRIMARY KEY (city, logged)
) PARTITION BY RANGE (logged);
CREATE TABLE sessions (
  id integer NOT NULL,
  label text COLLATE "C",
  CONSTRAINT sessions_id_key UNIQUE (id, label)
) PARTITION BY HASH (id, label COLLATE "C");
CREATE TABLE tags (
  name text NOT NULL,
  note text
) PARTITION BY LIST ((lower(name)));
