CREATE FUNCTION guard() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END';
CREATE TABLE t (id integer);
CREATE EVENT TRIGGER run ON ddl_command_end EXECUTE FUNCTION guard();
