CREATE SCHEMA a;
CREATE SCHEMA b;
CREATE TABLE b.product (
  id serial PRIMARY KEY,
  name text NOT NULL
);
CREATE INDEX item_by_name ON b.product (name);
CREATE TABLE b.ticket (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
CREATE TABLE b.link (item integer REFERENCES b.product, ticket integer REFERENCES b.ticket);
CREATE VIEW b.item_names AS SELECT name FROM b.product;
