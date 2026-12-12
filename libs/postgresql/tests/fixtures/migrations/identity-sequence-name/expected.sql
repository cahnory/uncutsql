BEGIN;
ALTER SEQUENCE public.ticket_id_seq RENAME TO ticket_numbers;
ALTER SEQUENCE public.ticket_other_seq RENAME TO ticket_other;
COMMIT;
