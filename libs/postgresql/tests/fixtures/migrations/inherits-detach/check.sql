-- Fails with division by zero if the parent still reads the child.
SELECT 1 / ((SELECT count(*) FROM child) * (1 - (SELECT count(*) FROM parent)))::integer;
