CREATE TABLE t (a integer);
CREATE FUNCTION cf(integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';
CREATE DEFAULT CONVERSION c1 FOR 'LATIN1' TO 'UTF8' FROM cf;
CREATE CONVERSION c2 FOR 'LATIN1' TO 'UTF8' FROM cf;
ALTER CONVERSION c2 OWNER TO pg_read_all_data;
