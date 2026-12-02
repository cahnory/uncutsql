-- Calls to declared functions in every position ADR 0023 Decision 5 resolves.
CREATE SCHEMA app;
CREATE FUNCTION double(a integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT a * 2';
CREATE FUNCTION app.positive(a integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT a > 0';
CREATE FUNCTION app.seed() RETURNS integer LANGUAGE sql AS 'SELECT 7';
CREATE FUNCTION app.pad(a integer, b integer DEFAULT 1) RETURNS integer LANGUAGE sql IMMUTABLE
  AS 'SELECT a + b';
CREATE FUNCTION app.wrapped(a integer DEFAULT app.seed()) RETURNS integer LANGUAGE sql
  AS 'SELECT a';
CREATE FUNCTION lower(a integer[]) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ''x''';
CREATE TABLE app.t (
  a integer DEFAULT app.seed() CHECK (app.positive(a)),
  b integer GENERATED ALWAYS AS (double(a)) STORED,
  c integer GENERATED ALWAYS AS (a + 1) VIRTUAL,
  d integer DEFAULT public.double(1),
  e integer,
  f text DEFAULT pg_catalog.lower('A') CONSTRAINT t_f CHECK (public.lower(ARRAY[1]) = 'x'),
  CONSTRAINT t_pad CHECK (app.pad(a) > 0 AND app.pad(a, 2) > 0),
  CONSTRAINT t_upper CHECK (upper('a') = 'A')
);
ALTER TABLE app.t ALTER COLUMN e SET DEFAULT app.seed();
ALTER TABLE app.t ADD CONSTRAINT t_alter CHECK (app.positive(b));
CREATE INDEX t_expr ON app.t (app.pad(a, b));
CREATE INDEX t_predicate ON app.t (a) WHERE app.positive(a);
CREATE VIEW app.v AS SELECT app.seed() AS s, double(a) AS d FROM app.t;
CREATE MATERIALIZED VIEW app.m AS SELECT app.pad(a) AS p FROM app.t;
