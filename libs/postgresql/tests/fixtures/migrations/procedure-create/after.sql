CREATE TABLE log (n integer);
CREATE PROCEDURE add_log(IN v integer DEFAULT 1, INOUT total integer DEFAULT 0) LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$ INSERT INTO log VALUES (v); SELECT total + v $$;
CREATE PROCEDURE clear_log() LANGUAGE sql BEGIN ATOMIC DELETE FROM log; END;
CREATE FUNCTION add_log(integer, integer, integer) RETURNS integer LANGUAGE sql AS $$ SELECT $1 + $2 + $3 $$;
