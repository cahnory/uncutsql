-- Fails with division by zero unless the rows survived both switches and each new sequence
-- starts at its declared START, above the existing rows (P4b, P4e, P4f).
SELECT 1 / (SELECT count(*) FROM a WHERE id IN (1, 2))::integer / 2;
SELECT 1 / (SELECT count(*) FROM b WHERE id IN (1, 2))::integer / 2;
INSERT INTO a (note) VALUES ('z');
INSERT INTO b (note) VALUES ('z');
SELECT 1 / (SELECT count(*) FROM a WHERE id = 5 AND note = 'z')::integer;
SELECT 1 / (SELECT count(*) FROM b WHERE id = 3 AND note = 'z')::integer;
-- The identity took the name the dropped serial sequence freed (P4b), not a_id_seq1 (P4c).
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'a_id_seq')::integer;
SELECT 1 / (1 - (SELECT count(*) FROM pg_class WHERE relname = 'a_id_seq1'))::integer;
