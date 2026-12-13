CREATE EXTENSION btree_gist;
CREATE TABLE booking (id integer PRIMARY KEY, room integer, during int4range, note text, CONSTRAINT booking_room_key UNIQUE (room),
  CONSTRAINT booking_no_overlap EXCLUDE USING gist (room WITH =, during WITH &&) INCLUDE (note) WITH (fillfactor = 70) WHERE (room > 0) DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE slot (id integer PRIMARY KEY, a integer, b text, EXCLUDE (a WITH =), EXCLUDE USING hash (b WITH =));
