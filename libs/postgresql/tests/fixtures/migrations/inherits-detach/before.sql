CREATE TABLE parent (
  id integer PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE child (
  id integer NOT NULL,
  name text NOT NULL,
  extra integer
) INHERITS (parent);
