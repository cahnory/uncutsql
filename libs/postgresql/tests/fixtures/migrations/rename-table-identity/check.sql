-- The sequences carry the declared names and keep their position: the next rows continue.
INSERT INTO product (label) VALUES ('c');
SELECT 1 / (SELECT count(*) FROM product WHERE id = 12 AND mark = 3 AND label = 'c')::integer;
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname IN ('product_id_seq', 'product_mark_seq'))::integer / 2;
