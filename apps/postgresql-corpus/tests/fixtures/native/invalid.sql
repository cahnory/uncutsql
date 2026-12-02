-- Self-written fixture: the second statement references a missing table.
CREATE TABLE authors (id integer PRIMARY KEY);

CREATE TABLE books (
  id integer PRIMARY KEY,
  author_id integer REFERENCES publishers (id)
);
