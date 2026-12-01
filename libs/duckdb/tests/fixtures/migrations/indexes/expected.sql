BEGIN;
DROP INDEX main.t_id;
DROP INDEX main.t_a;
DROP INDEX main.t_old;
CREATE UNIQUE INDEX t_id ON main.t (id);
CREATE INDEX t_new ON main.t (b);
CREATE INDEX t_lower ON main.t ((lower(b)));
COMMIT;
