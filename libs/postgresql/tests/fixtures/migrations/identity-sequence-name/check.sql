-- The existing sequence is renamed and keeps its position.
INSERT INTO ticket (label) VALUES ('c');
SELECT 1 / (SELECT count(*) FROM ticket WHERE id = 3 AND label = 'c')::integer;
SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket_numbers')::integer;
SELECT 1 / (1 - (SELECT count(*) FROM pg_class WHERE relname = 'ticket_id_seq'))::integer;
