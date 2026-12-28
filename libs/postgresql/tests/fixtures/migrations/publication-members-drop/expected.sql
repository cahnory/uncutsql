BEGIN;
ALTER PUBLICATION supabase_realtime DROP TABLE public.logs, public.messages;
COMMIT;
