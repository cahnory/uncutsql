BEGIN;
CREATE SERVER s2 FOREIGN DATA WRAPPER w;
CREATE FOREIGN TABLE public.ft (
  id INTEGER OPTIONS (column_name 'remote_id') CONSTRAINT ft_id_not_null NOT NULL,
  name TEXT OPTIONS (column_name 'remote_name', quoted 'yes'),
  CONSTRAINT ft_id_check CHECK (id > 0)
) SERVER s2 OPTIONS (schema_name 'remote', table_name 'items');
CREATE FOREIGN TABLE public.ft_plain (
  a INTEGER
) SERVER s;
COMMIT;
