SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket_id_seq' AND relpersistence = 'u')::integer;
