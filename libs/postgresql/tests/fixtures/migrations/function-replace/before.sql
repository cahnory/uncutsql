CREATE FUNCTION k(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 2 $$;
CREATE FUNCTION label(n integer DEFAULT 1) RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'n' || n $$;
CREATE FUNCTION gone() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;
CREATE TABLE t (
  a integer DEFAULT k(1),
  g integer GENERATED ALWAYS AS (k(a)) STORED,
  CONSTRAINT t_k_check CHECK (k(a) < 1000)
);
CREATE INDEX t_k_idx ON t (k(a));
CREATE VIEW v AS SELECT a, k(a) AS x, label() AS l FROM t;
