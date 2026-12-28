BEGIN;
ALTER TABLE public.t RENAME TO u;
ALTER TABLE public.u RENAME COLUMN c TO d;
ALTER SEQUENCE public.t_id_seq RENAME TO u_id_seq;
ALTER TABLE public.u RENAME CONSTRAINT t_id_not_null TO u_id_not_null;
COMMIT;
