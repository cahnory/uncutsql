-- Fails with division by zero unless the rows survived the renames and the retype (P3, P8) and
-- the renamed sequence still numbers the column: its default follows it by OID.
INSERT INTO item (note) VALUES ('c');
SELECT 1 / (SELECT count(*) FROM item WHERE id = 3 AND note = 'c')::integer;
SELECT 1 / (SELECT count(*) FROM pg_sequences
  WHERE sequencename = 'item_id_seq' AND data_type = 'bigint'::regtype)::integer;
-- START WITH sets the restart value, not the next value; the new increment applies (P7b).
SELECT 1 / (SELECT count(*) FROM (SELECT nextval('counter') AS v) s WHERE v = 7)::integer;
-- The created sequence starts at its START and is owned by u.n.
SELECT 1 / (SELECT count(*) FROM (SELECT nextval('fresh') AS v) s WHERE v = 10)::integer;
SELECT 1 / (SELECT count(*) FROM pg_depend d JOIN pg_attribute a
  ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
  WHERE d.objid = 'fresh'::regclass AND d.deptype = 'a' AND a.attname = 'n')::integer;
-- The released sequence survived the drop of its former owner.
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'loose' AND relkind = 'S')::integer;
