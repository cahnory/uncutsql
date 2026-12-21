CREATE TABLE t (id integer);
CREATE FOREIGN DATA WRAPPER w;
CREATE SERVER s FOREIGN DATA WRAPPER w;
CREATE SERVER s2 FOREIGN DATA WRAPPER w;
CREATE FOREIGN TABLE ft (
  id integer OPTIONS (column_name 'remote_id') NOT NULL,
  name text OPTIONS (column_name 'remote_name', quoted 'yes'),
  CONSTRAINT ft_id_check CHECK (id > 0)
) SERVER s2 OPTIONS (schema_name 'remote', table_name 'items');
CREATE FOREIGN TABLE ft_plain (a integer) SERVER s;
