CREATE TABLE parent (
  id integer PRIMARY KEY,
  code text UNIQUE NULLS NOT DISTINCT,
  label text,
  CONSTRAINT label_not_empty CHECK (label <> '')
);
CREATE TABLE child (
  id integer,
  parent integer,
  code text REFERENCES parent (code),
  amount integer CHECK (amount >= 0),
  tag text,
  other integer UNIQUE,
  PRIMARY KEY (id, other),
  FOREIGN KEY (parent) REFERENCES parent ON DELETE SET NULL,
  UNIQUE (amount, tag),
  CHECK (other > 0)
);
