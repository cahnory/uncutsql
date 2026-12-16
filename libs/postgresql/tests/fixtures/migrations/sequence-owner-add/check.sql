SELECT 1 / (SELECT count(*) FROM pg_class WHERE relname = 'ticket_numbers' AND pg_get_userbyid(relowner) = 'pg_monitor')::integer;
