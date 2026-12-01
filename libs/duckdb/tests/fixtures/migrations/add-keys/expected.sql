-- WARNING: Setting NOT NULL on main.t.id fails the migration if a row holds NULL.
-- WARNING: Adding PRIMARY KEY (id) to main.t fails the migration if rows hold duplicates.
-- WARNING: Adding UNIQUE (a, b) to main.t fails the migration if rows hold duplicates.
BEGIN;
ALTER TABLE main.t ALTER COLUMN id SET NOT NULL;
ALTER TABLE main.t ADD PRIMARY KEY (id);
ALTER TABLE main.t ADD UNIQUE (a, b);
COMMIT;
