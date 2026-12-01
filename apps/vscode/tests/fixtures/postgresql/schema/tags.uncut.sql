CREATE TABLE tags (
  id integer PRIMARY KEY,
  parent integer REFERENCES tags (id),
  owner integer REFERENCES nowhere (id)
);
