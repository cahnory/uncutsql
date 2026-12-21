DECLARE EXTERNAL PUBLICATION supabase_realtime;
CREATE TABLE messages (id integer PRIMARY KEY, body text, room integer);
CREATE TABLE rooms (id integer PRIMARY KEY, name text);
CREATE TABLE logs (id integer PRIMARY KEY);
ALTER PUBLICATION supabase_realtime ADD TABLE messages (id, room) WHERE (room > 0), rooms WHERE (id > 1), logs;
