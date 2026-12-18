CREATE TABLE t (id integer, a integer);
CREATE TABLE log (id integer, a integer);
CREATE RULE r_change AS ON INSERT TO t DO ALSO INSERT INTO log (id, a) VALUES (NEW.id, NEW.a);
CREATE RULE r_event AS ON INSERT TO t DO ALSO NOTIFY t_changed;
CREATE RULE r_gone AS ON DELETE TO t DO ALSO INSERT INTO log (id, a) VALUES (OLD.id, OLD.a);
CREATE RULE r_same AS ON UPDATE TO t DO ALSO NOTIFY t_updated;
