CREATE TABLE item (id integer PRIMARY KEY, name text, price integer);
CREATE VIEW priced WITH (security_invoker = true) AS SELECT id, price, name FROM item WHERE price >= 0;
ALTER VIEW priced ALTER COLUMN price SET DEFAULT 1;
ALTER VIEW priced ALTER COLUMN name SET DEFAULT 'unnamed';
CREATE VIEW expensive AS SELECT id FROM priced WHERE price > 100;
