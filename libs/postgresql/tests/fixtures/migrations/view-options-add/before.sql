CREATE TABLE item (id integer PRIMARY KEY, name text, price integer);
CREATE VIEW names AS SELECT id, name FROM item;
CREATE VIEW priced AS SELECT id, price FROM item WHERE price > 0;
