-- Column definitions: types, collations, NULL and NOT NULL, qualified and quoted names.
CREATE SCHEMA app;
CREATE TABLE app.people (
  id bigint NOT NULL,
  name text COLLATE "C" NOT NULL,
  nickname varchar(20) NULL,
  "Score" numeric(10, 2),
  tags text[],
  matrix integer ARRAY[3],
  born date,
  updated_at timestamptz(3)
);
CREATE TABLE "Mixed Case" ("Column" INT4, "select" text, period integer, exclude integer);
create table public.lower (value text collate "POSIX");
