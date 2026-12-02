CREATE FUNCTION k(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 2 $$;
CREATE FUNCTION twice(n integer DEFAULT k(1)) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT n * 2 $$;
CREATE TABLE t (
  a integer DEFAULT k(1),
  g integer NOT NULL GENERATED ALWAYS AS (k(a)) STORED,
  r integer DEFAULT k(2),
  CONSTRAINT t_k_check CHECK (k(a) < 1000)
);
CREATE INDEX t_k_idx ON t (k(a));
CREATE VIEW v AS SELECT a, k(a) AS x FROM t;
