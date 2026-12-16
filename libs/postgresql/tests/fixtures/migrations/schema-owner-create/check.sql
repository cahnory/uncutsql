SELECT 1 / (SELECT count(*) FROM pg_namespace WHERE nspname = 'app' AND pg_get_userbyid(nspowner) = 'pg_monitor')::integer;
