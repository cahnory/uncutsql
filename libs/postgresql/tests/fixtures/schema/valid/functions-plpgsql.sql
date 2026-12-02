-- plpgsql functions: trigger result, SECURITY DEFINER with SET search_path, body quoting.
CREATE SCHEMA app;
CREATE TABLE app.t (id integer, touched boolean);
CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.touched := true;
  RETURN NEW;
END;
$$;
CREATE FUNCTION app.secure(a integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = app, public AS $function$
BEGIN
  RETURN a + 1; -- a comment
END;
$function$;
CREATE FUNCTION app.quoted_path() RETURNS void LANGUAGE 'plpgsql' SET search_path TO "App", 'x y', '' AS $$begin end$$;
CREATE FUNCTION app.dollars() RETURNS text LANGUAGE plpgsql AS $f$ BEGIN RETURN $$ x $$; END $f$;
CREATE FUNCTION app.single_quoted() RETURNS text LANGUAGE sql AS 'SELECT ''it''''s''';
CREATE FUNCTION app.escaped() RETURNS text LANGUAGE sql AS E'SELECT ''a\nb''';
CREATE FUNCTION app.nulls(a integer) RETURNS integer LANGUAGE sql RETURNS NULL ON NULL INPUT EXTERNAL SECURITY INVOKER VOLATILE PARALLEL RESTRICTED AS 'SELECT a';
CREATE FUNCTION app.base() RETURNS integer LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION app.chained(a integer DEFAULT app.base()) RETURNS integer LANGUAGE sql AS 'SELECT a';
