INSERT INTO ticket DEFAULT VALUES;
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket_id_seq' AND relpersistence = 'u')::integer;
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket_other_seq' AND relpersistence = 'p')::integer;
