BEGIN;
CREATE SEQUENCE public.ticket_extra AS BIGINT;
ALTER SEQUENCE public.ticket_extra SET UNLOGGED;
ALTER SEQUENCE public.ticket_numbers SET UNLOGGED;
COMMIT;
