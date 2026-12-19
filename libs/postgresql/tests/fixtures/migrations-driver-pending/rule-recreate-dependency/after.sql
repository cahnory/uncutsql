CREATE FUNCTION bump(integer) RETURNS bigint LANGUAGE sql IMMUTABLE AS 'SELECT $1 + 1';
CREATE TABLE t (id integer, a integer);
CREATE TABLE log (id integer, a bigint);
CREATE TABLE audit (id integer);
CREATE VIEW v AS SELECT id, a, id + a AS total FROM t;
CREATE RULE r_retype AS ON INSERT TO t DO ALSO INSERT INTO log (id, a) VALUES (NEW.id, NEW.a);
CREATE RULE r_view AS ON INSERT TO audit DO ALSO INSERT INTO log (id) SELECT id FROM v;
CREATE RULE r_function AS ON DELETE TO t DO ALSO INSERT INTO log (id, a) VALUES (OLD.id, bump(OLD.a));
ALTER TABLE t DISABLE RULE r_function;
