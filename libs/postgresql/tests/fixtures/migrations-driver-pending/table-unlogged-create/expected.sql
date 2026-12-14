BEGIN;
CREATE UNLOGGED TABLE public.scratch (
  id INTEGER CONSTRAINT scratch_id_not_null NOT NULL,
  note TEXT
) WITH (autovacuum_enabled = false, fillfactor = 70);
COMMIT;
