CREATE TABLE item (
  id integer PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK (name <> ''),
  parent integer REFERENCES item
);
CREATE INDEX item_by_name ON item (name);
CREATE VIEW item_names AS SELECT name FROM item;
