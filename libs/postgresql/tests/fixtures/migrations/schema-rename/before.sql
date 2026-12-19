CREATE SCHEMA a;
CREATE TABLE a.item (id serial PRIMARY KEY, name text NOT NULL);
CREATE VIEW a.item_names AS SELECT name FROM a.item;
CREATE SEQUENCE a.counter;
