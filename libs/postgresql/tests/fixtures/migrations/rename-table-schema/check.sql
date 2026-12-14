-- Fails with division by zero unless the seeded rows survived in the new schema.
SELECT 1 / (SELECT count(*) FROM b.product WHERE name = 'x')::integer;
SELECT 1 / (SELECT count(*) FROM b.item_names)::integer / 2;
INSERT INTO b.ticket DEFAULT VALUES;
SELECT 1 / (SELECT count(*) FROM b.ticket WHERE id = 2)::integer;
