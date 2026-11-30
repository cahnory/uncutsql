-- Fails with division by zero unless the seeded rows survived the constraint changes.
SELECT 1 / (SELECT count(*) FROM child JOIN parent ON parent.code = child.code
  WHERE child.id = 2 AND child.parent = 2 AND amount = 6 AND tag = 'y' AND other = 20)::integer;
-- The changed foreign key sets the reference to NULL instead of refusing the delete.
DELETE FROM child WHERE id = 1;
UPDATE child SET code = NULL;
DELETE FROM parent WHERE id = 2;
SELECT 1 / (SELECT count(*) FROM child WHERE id = 2 AND parent IS NULL)::integer;
