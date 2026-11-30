CREATE TABLE item (id integer PRIMARY KEY, price numeric(10, 2), name text);
CREATE VIEW priced AS SELECT id, price, name FROM item WHERE price >= 0;
CREATE VIEW expensive AS SELECT id FROM priced WHERE price > 100;
CREATE VIEW names AS SELECT name FROM item;
CREATE VIEW cheap AS SELECT id FROM priced WHERE price < 10;
