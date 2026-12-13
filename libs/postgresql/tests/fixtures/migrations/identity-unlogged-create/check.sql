-- The identity sequence of the new table is unlogged; the table is not.
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket_id_seq' AND relpersistence = 'u')::integer;
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket' AND relpersistence = 'p')::integer;
