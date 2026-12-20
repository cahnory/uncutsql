-- WARNING: Dropping table public.becomes_foreign removes all its data.
BEGIN;
DROP VIEW public.v;
DROP FOREIGN TABLE public.moved, public.becomes_table;
DROP TABLE public.becomes_foreign;
CREATE FOREIGN TABLE public.moved (
  a INTEGER OPTIONS (column_name 'x')
) SERVER s2 OPTIONS (table_name 'r');
CREATE TABLE public.becomes_table (
  a INTEGER
);
CREATE FOREIGN TABLE public.becomes_foreign (
  a INTEGER
) SERVER s;
CREATE VIEW public.v AS SELECT a FROM public.moved;
COMMIT;
