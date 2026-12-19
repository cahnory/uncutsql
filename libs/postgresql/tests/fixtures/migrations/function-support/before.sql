CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal IMMUTABLE STRICT ROWS 1000 AS 'generate_series_int4';
