SELECT 1 / (SELECT count(*) FROM pg_aggregate a JOIN pg_proc p ON p.oid = a.aggfnoid WHERE p.proname = 'total' AND pg_get_userbyid(p.proowner) = 'pg_read_all_data')::integer;
