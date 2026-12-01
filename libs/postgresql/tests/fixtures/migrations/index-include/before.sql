CREATE TABLE item (id integer PRIMARY KEY, sku text NOT NULL, price integer, qty integer);
CREATE UNIQUE INDEX item_sku ON item (sku) INCLUDE (price);
CREATE INDEX item_qty ON item (qty) INCLUDE (sku);
