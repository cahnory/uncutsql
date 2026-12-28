CREATE FOREIGN DATA WRAPPER w;
CREATE SERVER s FOREIGN DATA WRAPPER w;
CREATE FOREIGN TABLE ft (
  id bigint OPTIONS (column_name 'b', added 'y') NOT NULL,
  note text OPTIONS (column_name 'n'),
  extra integer OPTIONS (column_name 'e'),
  CONSTRAINT ft_check CHECK (id > 0),
  CONSTRAINT ft_extra CHECK (extra > 0)
) SERVER s OPTIONS (schema_name 'c', table_name 'b', added 'z');
CREATE FOREIGN TABLE untouched (a integer) SERVER s;
