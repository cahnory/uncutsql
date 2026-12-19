CREATE TABLE item (id integer PRIMARY KEY, name text, price integer);
CREATE VIEW priced WITH (security_barrier = true) AS SELECT id, price FROM item WHERE price IS NOT NULL;
ALTER VIEW priced ALTER COLUMN price SET DEFAULT 1;
COMMENT ON VIEW priced IS 'Items with a price';
CREATE VIEW expensive AS SELECT id FROM priced WHERE price > 100;
