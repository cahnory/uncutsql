CREATE TABLE item (id integer PRIMARY KEY, price numeric(10, 2), name text);
CREATE VIEW priced AS SELECT id, price FROM item WHERE price IS NOT NULL;
CREATE VIEW expensive AS SELECT id FROM priced WHERE price > 100;
CREATE VIEW names AS SELECT name FROM item;
CREATE VIEW retired AS SELECT id FROM item WHERE price IS NULL;
