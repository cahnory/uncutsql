BEGIN;
ALTER TABLE a.item SET SCHEMA b;
ALTER TABLE b.item RENAME TO product;
ALTER TABLE b.product RENAME CONSTRAINT item_pkey TO product_pkey;
ALTER TABLE b.product RENAME CONSTRAINT item_id_not_null TO product_id_not_null;
COMMIT;
