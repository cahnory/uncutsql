-- WARNING: Changing column main.t.n from INTEGER to BIGINT: rows that do not convert fail the migration.
-- WARNING: Changing column main.t.label from INTEGER to VARCHAR: rows that do not convert fail the migration.
-- WARNING: Changing column main.ti.n from INTEGER to BIGINT: rows that do not convert fail the migration.
-- WARNING: Changing column main.ti.label from INTEGER to VARCHAR: rows that do not convert fail the migration.
BEGIN;
DROP VIEW main.labels;
DROP INDEX main.ti_id;
ALTER TABLE main.t ALTER COLUMN n SET DATA TYPE BIGINT;
ALTER TABLE main.t ALTER COLUMN label SET DATA TYPE VARCHAR;
ALTER TABLE main.ti ALTER COLUMN n SET DATA TYPE BIGINT;
ALTER TABLE main.ti ALTER COLUMN label SET DATA TYPE VARCHAR;
CREATE INDEX ti_id ON main.ti (id);
CREATE VIEW main.labels AS SELECT label FROM t;
COMMIT;
