DECLARE EXTERNAL PUBLICATION supabase_realtime;
CREATE TABLE messages (id integer PRIMARY KEY, body text);
CREATE TABLE rooms (id integer PRIMARY KEY);
ALTER PUBLICATION supabase_realtime ADD TABLE messages (id, body), rooms;
