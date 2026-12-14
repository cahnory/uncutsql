CREATE TABLE parent (
  id integer PRIMARY KEY,
  name text NOT NULL,
  note text,
  CONSTRAINT parent_name_filled CHECK (name <> '')
);
CREATE TABLE child () INHERITS (parent);
CREATE TABLE grandchild () INHERITS (child);
