BEGIN;
CREATE TABLE public.scratch (
  id INTEGER CONSTRAINT scratch_id_not_null NOT NULL,
  note TEXT
) WITH (autovacuum_enabled = false, fillfactor = 70);
CREATE TABLE public.ledger (
  id INTEGER CONSTRAINT ledger_id_not_null NOT NULL,
  code TEXT CONSTRAINT ledger_code_not_null NOT NULL,
  note TEXT
) WITH (fillfactor = 80);
CREATE TABLE public.audit (
  id INTEGER
);
CREATE UNIQUE INDEX ledger_by_code ON public.ledger (code);
CREATE INDEX ledger_by_note ON public.ledger (note);
ALTER TABLE public.ledger CLUSTER ON ledger_by_note;
ALTER TABLE public.ledger REPLICA IDENTITY USING INDEX ledger_by_code;
ALTER TABLE public.audit REPLICA IDENTITY FULL;
COMMIT;
