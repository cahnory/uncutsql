CREATE SCHEMA b;
CREATE TABLE b.item (id integer PRIMARY KEY, name text NOT NULL);
CREATE VIEW b.item_names AS SELECT upper(name) AS name FROM b.item;
