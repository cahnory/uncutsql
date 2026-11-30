CREATE TABLE product (
  id integer PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK (name <> ''),
  parent integer REFERENCES product
);
CREATE INDEX item_by_name ON product (name);
CREATE VIEW item_names AS SELECT name FROM product;
