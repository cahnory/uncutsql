CREATE SCHEMA a;
CREATE SCHEMA b;
CREATE TABLE a.item (
  id serial PRIMARY KEY,
  name text NOT NULL
);
CREATE INDEX item_by_name ON a.item (name);
CREATE TABLE a.ticket (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
CREATE TABLE b.link (item integer REFERENCES a.item, ticket integer REFERENCES a.ticket);
CREATE VIEW b.item_names AS SELECT name FROM a.item;
