CREATE FUNCTION cf(integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';
CREATE FUNCTION cf2(integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'utf8_to_iso8859_1';
CREATE FUNCTION cf3(integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';
CREATE FUNCTION cf4(integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859', 'utf8_to_iso8859';
CREATE DEFAULT CONVERSION c1 FOR 'LATIN1' TO 'UTF8' FROM cf3;
CREATE CONVERSION c2 FOR 'UTF8' TO 'LATIN2' FROM cf4;
CREATE CONVERSION c3 FOR 'LATIN1' TO 'UTF8' FROM cf;
CREATE CONVERSION c4 FOR 'LATIN1' TO 'UTF8' FROM cf;
ALTER CONVERSION c4 OWNER TO pg_read_all_data;
