// Commented schemas that the native suite applies and reads back from `pg_description`. Migration
// lowering refuses comments, so they are not fixtures of the migration oracle.

/** A comment on every target kind (ADR 0029 Decision 1). Functions of one name differ in arity. */
export const commented = `
CREATE SCHEMA app;
CREATE EXTENSION citext;
CREATE TYPE app.mood AS ENUM ('ok');
CREATE SEQUENCE app.counter;
CREATE FUNCTION app.f(x integer, y public.citext) RETURNS integer LANGUAGE sql AS 'select 1';
CREATE FUNCTION app.f(x integer) RETURNS integer LANGUAGE sql AS 'select 1';
CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
CREATE TABLE app.t (
  id serial,
  a integer CHECK (a > 0),
  b integer,
  PRIMARY KEY (id),
  UNIQUE (a),
  FOREIGN KEY (b) REFERENCES app.t (id),
  CONSTRAINT both_set CHECK (a > b)
);
CREATE INDEX t_b ON app.t (b);
CREATE VIEW app.v AS SELECT t.a, t.b AS other FROM app.t;
CREATE MATERIALIZED VIEW app.m AS SELECT t.a FROM app.t;
CREATE TRIGGER touched BEFORE UPDATE ON app.t FOR EACH ROW EXECUTE FUNCTION app.touch();
COMMENT ON SCHEMA public IS 'the public schema';
COMMENT ON SCHEMA app IS 'schema';
COMMENT ON EXTENSION citext IS 'extension';
COMMENT ON TYPE app.mood IS 'type';
COMMENT ON SEQUENCE app.counter IS 'sequence';
COMMENT ON SEQUENCE app.t_id_seq IS 'serial';
COMMENT ON FUNCTION app.f(IN first integer, second public.citext) IS 'function';
COMMENT ON TABLE app.t IS 'table';
COMMENT ON COLUMN app.t.b IS 'column b';
COMMENT ON COLUMN app.t.a IS 'column a';
COMMENT ON CONSTRAINT t_pkey ON app.t IS 'primary key';
COMMENT ON CONSTRAINT t_a_check ON app.t IS 'column check';
COMMENT ON CONSTRAINT t_a_key ON app.t IS 'unique';
COMMENT ON CONSTRAINT t_b_fkey ON app.t IS 'foreign key';
COMMENT ON CONSTRAINT both_set ON app.t IS 'named check';
COMMENT ON INDEX app.t_b IS 'index';
COMMENT ON VIEW app.v IS 'view';
COMMENT ON COLUMN app.v.other IS 'view column other';
COMMENT ON COLUMN app.v.a IS 'view column a';
COMMENT ON MATERIALIZED VIEW app.m IS 'materialized view';
COMMENT ON COLUMN app.m.a IS 'materialized column';
COMMENT ON TRIGGER touched ON app.t IS E'line1\\nline2';
`;

/** Quoted and reserved names, and texts with quotes, backslashes, dollars and line breaks. */
export const quotedComments = `
CREATE SCHEMA "My App";
CREATE EXTENSION "uuid-ossp";
CREATE TYPE "My App"."Mood" AS ENUM ('ok');
CREATE TABLE "My App"."order" ("Group" integer CONSTRAINT "A Check" CHECK ("Group" > 0), "current_user" text);
CREATE INDEX "An Index" ON "My App"."order" ("Group");
COMMENT ON SCHEMA "My App" IS 'it''s a "schema"';
COMMENT ON EXTENSION "uuid-ossp" IS $$it's $ quoted$$;
COMMENT ON TYPE "My App"."Mood" IS E'back\\\\slash \\\\n';
COMMENT ON TABLE "My App"."order" IS 'first
  second */ -- end
';
COMMENT ON COLUMN "My App"."order"."Group" IS E'windows\\r\\nline\\ttab';
COMMENT ON COLUMN "My App"."order"."current_user" IS ' ';
COMMENT ON CONSTRAINT "A Check" ON "My App"."order" IS $note$$$ nested $$$note$;
COMMENT ON INDEX "My App"."An Index" IS 'é 漢 🎉';
`;

/** The comments PostgreSQL already gives: the model holds none. */
export const defaultComments = `
CREATE EXTENSION citext;
CREATE EXTENSION "uuid-ossp";
COMMENT ON SCHEMA public IS 'standard public schema';
COMMENT ON EXTENSION citext IS 'data type for case-insensitive character strings';
COMMENT ON EXTENSION "uuid-ossp" IS 'generate universally unique identifiers (UUIDs)';
`;
