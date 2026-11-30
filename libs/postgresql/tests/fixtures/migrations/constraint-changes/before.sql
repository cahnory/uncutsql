CREATE TABLE parent (
  id integer PRIMARY KEY,
  code text CONSTRAINT parent_code_unique UNIQUE,
  label text,
  CONSTRAINT parent_label_check CHECK (label <> '')
);
CREATE TABLE child (
  id integer CONSTRAINT child_pk PRIMARY KEY,
  parent integer REFERENCES parent,
  code text REFERENCES parent (code),
  amount integer CHECK (amount > 0),
  tag text UNIQUE,
  other integer,
  CONSTRAINT child_amount_tag UNIQUE (amount, tag)
);
