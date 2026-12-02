CREATE FUNCTION k(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 2 $$;
CREATE TABLE t (
  a integer,
  CONSTRAINT t_k_check CHECK (k(a) < 100)
);
CREATE INDEX t_k_idx ON t (k(a));
