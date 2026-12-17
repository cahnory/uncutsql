BEGIN;
ALTER AGGREGATE public.total(INTEGER) OWNER TO pg_read_all_data;
COMMIT;
