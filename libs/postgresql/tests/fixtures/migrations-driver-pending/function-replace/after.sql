CREATE FUNCTION k(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 3 $$;
CREATE FUNCTION label(n integer DEFAULT 1) RETURNS text LANGUAGE sql STABLE PARALLEL SAFE COST 5 AS $$ SELECT 'n' || n $$;
CREATE FUNCTION added(n integer) RETURNS integer LANGUAGE plpgsql AS $body$
BEGIN
  RETURN n + 1;
END;
$body$;
CREATE TABLE t (
  a integer DEFAULT k(1),
  g integer GENERATED ALWAYS AS (k(a)) STORED,
  CONSTRAINT t_k_check CHECK (k(a) < 1000)
);
CREATE INDEX t_k_idx ON t (k(a));
CREATE VIEW v AS SELECT a, k(a) AS x, label() AS l FROM t;
