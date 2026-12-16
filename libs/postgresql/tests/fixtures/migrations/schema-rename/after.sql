CREATE SCHEMA b;
CREATE TABLE b.item (id serial PRIMARY KEY, name text NOT NULL);
CREATE VIEW b.item_names AS SELECT name FROM b.item;
CREATE SEQUENCE b.counter;
