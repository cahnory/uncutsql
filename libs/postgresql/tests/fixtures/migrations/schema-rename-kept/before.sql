CREATE SCHEMA a;
CREATE TABLE a.item (id integer PRIMARY KEY, name text NOT NULL);
CREATE VIEW a.item_names AS SELECT name FROM a.item;
