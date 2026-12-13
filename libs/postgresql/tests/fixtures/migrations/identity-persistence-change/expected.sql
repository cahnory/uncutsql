BEGIN;
ALTER SEQUENCE public.ticket_id_seq SET UNLOGGED;
ALTER SEQUENCE public.ticket_other_seq SET LOGGED;
COMMIT;
