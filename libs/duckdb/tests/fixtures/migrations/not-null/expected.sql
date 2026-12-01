-- WARNING: Setting NOT NULL on main.t.a fails the migration if a row holds NULL.
-- WARNING: Setting NOT NULL on main.ti.a fails the migration if a row holds NULL.
BEGIN;
DROP INDEX main.ti_id;
ALTER TABLE main.t ALTER COLUMN a SET NOT NULL;
ALTER TABLE main.t ALTER COLUMN b DROP NOT NULL;
ALTER TABLE main.ti ALTER COLUMN a SET NOT NULL;
ALTER TABLE main.ti ALTER COLUMN b DROP NOT NULL;
CREATE INDEX ti_id ON main.ti (id);
COMMIT;
