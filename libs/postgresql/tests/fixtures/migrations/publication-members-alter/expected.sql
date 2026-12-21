BEGIN;
ALTER PUBLICATION supabase_realtime DROP TABLE public.messages, public.rooms;
ALTER PUBLICATION supabase_realtime ADD TABLE public.messages (id, room) WHERE (room > 0), public.rooms WHERE (id > 1);
COMMIT;
