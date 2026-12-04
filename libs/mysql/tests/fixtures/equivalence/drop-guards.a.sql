CREATE TABLE audit (id int);
CREATE TABLE person (id int, note text);
ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE);
ALTER TABLE person ADD CONSTRAINT __uncutsql_guard_2 CHECK (note IS NULL);
DROP TABLE audit;
ALTER TABLE person DROP COLUMN note;
