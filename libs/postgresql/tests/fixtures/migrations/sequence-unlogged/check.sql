SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket_numbers' AND relpersistence = 'u')::integer;
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket_extra' AND relpersistence = 'u')::integer;
