CREATE TABLE base (
  id integer PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE child (
  extra integer
) INHERITS (base);
