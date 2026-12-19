CREATE TABLE t (id integer, a integer);
CREATE TABLE log (id integer, a integer);
CREATE RULE r_change AS ON INSERT TO t WHERE NEW.a > 0 DO ALSO INSERT INTO log (id, a) VALUES (NEW.id, NEW.a * 2);
CREATE RULE r_event AS ON UPDATE TO t DO INSTEAD NOTHING;
CREATE RULE r_new AS ON DELETE TO t DO ALSO NOTIFY t_deleted;
CREATE RULE r_same AS ON UPDATE TO t DO ALSO NOTIFY t_updated;
