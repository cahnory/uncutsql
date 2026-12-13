CREATE TABLE parent (
  id integer PRIMARY KEY,
  name text NOT NULL,
  CONSTRAINT parent_id_positive CHECK (id > 0)
);
CREATE TABLE child (
  extra integer,
  note text DEFAULT 'x'
) INHERITS (parent);
CREATE TABLE grandchild (
  tag text
) INHERITS (child);
