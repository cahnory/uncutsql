CREATE TABLE item (id integer PRIMARY KEY, name text, price integer);
CREATE VIEW priced WITH (security_barrier = true) AS SELECT price, id FROM item WHERE price >= 0 WITH LOCAL CHECK OPTION;
ALTER VIEW priced ALTER COLUMN price SET DEFAULT 1;
COMMENT ON VIEW priced IS 'Items with a price';
CREATE VIEW expensive AS SELECT id FROM priced WHERE price > 100;
