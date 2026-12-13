CREATE TABLE ledger (
  id integer NOT NULL,
  code text NOT NULL,
  CONSTRAINT ledger_pkey PRIMARY KEY (id) WITH (fillfactor = 70),
  CONSTRAINT ledger_code_key UNIQUE (code) WITH (fillfactor = 80)
);
