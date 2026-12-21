-- WARNING: Dropping column public.messages.body removes its data.
-- WARNING: Dropping table public.rooms removes all its data.
BEGIN;
ALTER PUBLICATION supabase_realtime DROP TABLE public.messages;
DROP TABLE public.rooms;
ALTER TABLE public.messages DROP COLUMN body;
ALTER TABLE public.messages ADD COLUMN text TEXT;
CREATE TABLE public.chats (
  id INTEGER CONSTRAINT chats_pkey PRIMARY KEY CONSTRAINT chats_id_not_null NOT NULL
);
ALTER PUBLICATION supabase_realtime ADD TABLE public.chats, public.messages (id, text);
COMMIT;
