-- Fails with division by zero unless the seeded rows survived under the new name.
SELECT 1 / (SELECT count(*) FROM product WHERE parent = 1)::integer;
SELECT 1 / (SELECT count(*) FROM item_names)::integer / 2;
