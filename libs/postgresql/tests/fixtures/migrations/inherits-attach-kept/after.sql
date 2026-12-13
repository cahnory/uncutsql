CREATE TABLE parent (
  id integer PRIMARY KEY,
  name text NOT NULL,
  note text
);
CREATE TABLE child (
  id integer NOT NULL,
  name text NOT NULL,
  note text
) INHERITS (parent);
