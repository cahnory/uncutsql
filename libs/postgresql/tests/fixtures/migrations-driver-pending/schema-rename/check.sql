-- Fails unless the rows survived in the renamed schema.
SELECT 1 / (SELECT count(*) FROM b.item_names)::integer / 2;
