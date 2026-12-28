CREATE FOREIGN DATA WRAPPER w;
CREATE SERVER s FOREIGN DATA WRAPPER w;
CREATE FOREIGN TABLE ft (
  id integer OPTIONS (column_name 'a', keep 'k') NOT NULL,
  note text OPTIONS (column_name 'n'),
  old text,
  CONSTRAINT ft_check CHECK (id > 0)
) SERVER s OPTIONS (schema_name 'a', table_name 'b', extra 'x');
CREATE FOREIGN TABLE untouched (a integer) SERVER s;
