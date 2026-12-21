BEGIN;
ALTER PUBLICATION supabase_realtime ADD TABLE public.messages (id, body) WHERE (room > 0), public.rooms;
COMMIT;
