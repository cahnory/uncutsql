-- Every nextval spelling, in CREATE TABLE and in ALTER TABLE ... SET DEFAULT.
CREATE SCHEMA app;
CREATE SEQUENCE ids;
CREATE SEQUENCE app.ids;
CREATE SEQUENCE "Mixed";
CREATE TABLE a (
  c1 bigint DEFAULT nextval('ids'),
  c2 bigint DEFAULT nextval('ids'::regclass),
  c3 bigint DEFAULT nextval(CAST('ids' AS regclass)),
  c4 bigint DEFAULT pg_catalog.nextval('public.ids'::regclass),
  c5 bigint DEFAULT nextval('app.ids'),
  c6 bigint DEFAULT nextval('"Mixed"'),
  c7 bigint DEFAULT nextval('IDS')
);
CREATE TABLE b (id bigint);
ALTER TABLE b ALTER COLUMN id SET DEFAULT nextval('ids'::regclass);
