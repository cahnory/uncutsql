BEGIN;
CREATE SCHEMA b;
DROP VIEW a.item_names;
ALTER TABLE a.item SET SCHEMA b;
CREATE VIEW b.item_names AS SELECT upper(name) AS name FROM b.item;
DROP SCHEMA a;
COMMIT;
