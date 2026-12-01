-- WARNING: Changing column main.c.l from INTEGER[] to BIGINT[]: rows that do not convert fail the migration.
-- WARNING: Changing column main.c.m from MAP(VARCHAR, INTEGER) to MAP(VARCHAR, VARCHAR): rows that do not convert fail the migration.
-- WARNING: Changing column main.c.a from INTEGER[2] to INTEGER[]: rows that do not convert fail the migration.
-- WARNING: Changing column main.c.la from INTEGER[] to INTEGER[2] fails the migration if a value of la does not hold 2 elements.
BEGIN;
ALTER TABLE main.c ALTER COLUMN l SET DATA TYPE BIGINT[];
ALTER TABLE main.c ALTER COLUMN m SET DATA TYPE MAP(VARCHAR, VARCHAR);
ALTER TABLE main.c ALTER COLUMN a SET DATA TYPE INTEGER[];
ALTER TABLE main.c ALTER COLUMN la SET DATA TYPE INTEGER[2];
COMMIT;
