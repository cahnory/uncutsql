-- WARNING: Changing column main.s.added from STRUCT(a INTEGER) to STRUCT(a INTEGER, b VARCHAR): rows that do not convert fail the migration.
-- WARNING: Changing column main.s.removed from STRUCT(a INTEGER, b VARCHAR) to STRUCT(a INTEGER): values of field b of removed are dropped.
-- WARNING: Changing column main.s.reordered from STRUCT(a INTEGER, b VARCHAR) to STRUCT(b VARCHAR, a INTEGER): rows that do not convert fail the migration.
-- WARNING: Changing column main.s.respelled from STRUCT(a INTEGER) to STRUCT(A INTEGER): rows that do not convert fail the migration.
-- WARNING: Changing column main.s.items from STRUCT(a INTEGER, b VARCHAR)[] to STRUCT(a INTEGER)[]: values of field b of items.element are dropped.
-- WARNING: Changing column main.si.removed from STRUCT(a INTEGER, b VARCHAR) to STRUCT(a INTEGER): values of field b of removed are dropped.
BEGIN;
DROP INDEX main.si_id;
ALTER TABLE main.s ALTER COLUMN added SET DATA TYPE STRUCT(a INTEGER, b VARCHAR);
ALTER TABLE main.s ALTER COLUMN removed SET DATA TYPE STRUCT(a INTEGER);
ALTER TABLE main.s ALTER COLUMN reordered SET DATA TYPE STRUCT(b VARCHAR, a INTEGER);
ALTER TABLE main.s ALTER COLUMN respelled SET DATA TYPE STRUCT(A INTEGER);
ALTER TABLE main.s ALTER COLUMN items SET DATA TYPE STRUCT(a INTEGER)[];
ALTER TABLE main.si ALTER COLUMN removed SET DATA TYPE STRUCT(a INTEGER);
CREATE INDEX si_id ON main.si (id);
COMMIT;
