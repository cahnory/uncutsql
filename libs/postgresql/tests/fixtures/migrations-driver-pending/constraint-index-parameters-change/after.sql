CREATE TABLE ledger (
  id integer NOT NULL,
  code text NOT NULL,
  CONSTRAINT ledger_pkey PRIMARY KEY (id) WITH (fillfactor = 90),
  CONSTRAINT ledger_code_key UNIQUE (code)
);
