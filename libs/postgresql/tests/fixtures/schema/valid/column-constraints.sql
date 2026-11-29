-- Column constraints: keys, references with match, actions and deferrability, CHECK, NULL.
CREATE TABLE parent (
  id integer PRIMARY KEY,
  code text CONSTRAINT parent_code_key UNIQUE NULLS NOT DISTINCT,
  label text UNIQUE NULLS DISTINCT DEFERRABLE INITIALLY IMMEDIATE
);
CREATE TABLE child (
  id integer CONSTRAINT child_pk PRIMARY KEY NOT DEFERRABLE,
  parent_id integer REFERENCES parent,
  parent_code text REFERENCES parent (code) MATCH FULL ON DELETE CASCADE ON UPDATE RESTRICT,
  other integer CONSTRAINT child_other_fk REFERENCES public.parent (id) MATCH SIMPLE
    ON UPDATE SET NULL ON DELETE SET DEFAULT INITIALLY DEFERRED DEFERRABLE,
  quantity integer CONSTRAINT quantity_nn NOT NULL CONSTRAINT quantity_positive CHECK (quantity > 0),
  note text NULL CHECK (note <> '' AND length(note) < 100),
  label text UNIQUE NOT NULL,
  flag boolean CONSTRAINT flag_null NULL
);
