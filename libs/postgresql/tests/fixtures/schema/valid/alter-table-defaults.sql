-- ALTER TABLE ... ALTER [COLUMN] ... SET DEFAULT folds into the column default.
CREATE SCHEMA app;
CREATE TABLE app.t (id integer NOT NULL, created timestamptz, flag boolean, n integer);
ALTER TABLE ONLY app.t ALTER COLUMN n SET DEFAULT 0;
ALTER TABLE app.t ALTER created SET DEFAULT now();
ALTER TABLE ONLY app.t ALTER COLUMN flag SET DEFAULT 1 = 2;
