DECLARE EXTERNAL PUBLICATION supabase_realtime;
CREATE TABLE messages (id integer PRIMARY KEY, text text);
CREATE TABLE chats (id integer PRIMARY KEY);
ALTER PUBLICATION supabase_realtime ADD TABLE messages (id, text), chats;
