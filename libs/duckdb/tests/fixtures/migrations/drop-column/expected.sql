-- WARNING: Dropping column main.t.a removes its data.
-- WARNING: Dropping column main.t.c removes its data.
-- WARNING: Dropping column main.ti.a removes its data.
-- WARNING: Dropping column main.ti.c removes its data.
BEGIN;
DROP INDEX main.ti_id;
ALTER TABLE main.t DROP COLUMN a;
ALTER TABLE main.t DROP COLUMN c;
ALTER TABLE main.ti DROP COLUMN a;
ALTER TABLE main.ti DROP COLUMN c;
CREATE INDEX ti_id ON main.ti (id);
COMMIT;
