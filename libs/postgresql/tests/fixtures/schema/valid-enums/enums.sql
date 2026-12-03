CREATE SCHEMA app;
CREATE SCHEMA "My App";

CREATE TYPE status AS ENUM ('open', 'closed');
CREATE TYPE app.empty AS ENUM ();
CREATE TYPE "Role" AS ENUM ('USER', 'ADMIN');
CREATE TYPE "select" AS ENUM ('it''s', '', ' a ', 'A', 'a', E'a\\b');
CREATE TYPE "My App"."Mixed Type" AS ENUM ('One');
CREATE TYPE app.size AS ENUM ('m');
ALTER TYPE app.size ADD VALUE 'xl';
ALTER TYPE app.size ADD VALUE 's' BEFORE 'm';
ALTER TYPE app.size ADD VALUE 'l' AFTER 'm';
ALTER TYPE app.size ADD VALUE 'xs' BEFORE 's';
ALTER TYPE app.size ADD VALUE 'xxl';

CREATE FUNCTION app.next_status(current status, sizes app.size[] DEFAULT '{s,m}'::app.size[])
  RETURNS status LANGUAGE sql IMMUTABLE AS 'SELECT current';
CREATE FUNCTION statuses(OUT first public.status, OUT mixed "My App"."Mixed Type"[])
  LANGUAGE sql AS 'SELECT NULL::public.status, NULL::"My App"."Mixed Type"[]';
CREATE FUNCTION app.roles() RETURNS SETOF "Role" LANGUAGE sql AS 'SELECT NULL::public."Role"';

CREATE TABLE app.items (
  id integer PRIMARY KEY,
  state status NOT NULL DEFAULT 'open',
  nothing app.empty,
  role "Role" DEFAULT CAST('USER' AS "Role"),
  word "select"[] DEFAULT ARRAY['A'::"select"],
  mixed "My App"."Mixed Type" DEFAULT 'One',
  size app.size DEFAULT 'm'::app.size,
  history app.size[3][2],
  past app.size ARRAY[4],
  CONSTRAINT known_state CHECK (state <> 'closed'::status)
);

CREATE INDEX items_state ON app.items (state enum_ops) WHERE state IN ('open', 'closed');
CREATE INDEX items_open ON app.items USING hash (state enum_ops) WHERE 'open' = state;
CREATE VIEW app.open_items AS
  SELECT i.id, i.state FROM app.items AS i WHERE i.state <> 'closed' AND i.size > 'xs';
