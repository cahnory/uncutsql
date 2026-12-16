BEGIN;
CREATE SEQUENCE public.ticket_numbers AS BIGINT;
ALTER SEQUENCE public.ticket_numbers SET UNLOGGED;
ALTER SEQUENCE public.ticket_numbers OWNER TO pg_monitor;
COMMIT;
