INSERT INTO ticket (label) VALUES ('a');
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket' AND relpersistence = 'u')::integer;
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket_id_seq' AND relpersistence = 'p')::integer;
