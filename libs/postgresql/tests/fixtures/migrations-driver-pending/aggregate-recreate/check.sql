SELECT 1 / (SELECT count(*) FROM pg_attribute WHERE attrelid = 'v'::regclass AND attname = 's' AND atttypid = 'bigint'::regtype)::integer;
