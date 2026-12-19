CREATE FUNCTION cf(integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';
CREATE FUNCTION cf2(integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'utf8_to_iso8859_1';
CREATE DEFAULT CONVERSION c1 FOR 'LATIN1' TO 'UTF8' FROM cf;
CREATE CONVERSION c2 FOR 'UTF8' TO 'LATIN1' FROM cf2;
CREATE CONVERSION c3 FOR 'LATIN1' TO 'UTF8' FROM cf;
