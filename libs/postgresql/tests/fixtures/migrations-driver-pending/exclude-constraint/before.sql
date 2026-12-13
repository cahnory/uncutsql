CREATE TABLE booking (id integer PRIMARY KEY, room integer, during int4range, note text, CONSTRAINT booking_room_key UNIQUE (room));
CREATE TABLE slot (id integer PRIMARY KEY, a integer, b text);
