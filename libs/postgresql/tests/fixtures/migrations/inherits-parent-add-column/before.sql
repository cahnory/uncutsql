CREATE TABLE parent (
  id integer PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE child () INHERITS (parent);
CREATE TABLE grandchild () INHERITS (child);
