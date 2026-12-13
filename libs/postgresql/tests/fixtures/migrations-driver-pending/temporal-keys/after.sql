CREATE EXTENSION btree_gist;
CREATE TABLE room (id integer PRIMARY KEY, label text);
CREATE TABLE booking (id integer PRIMARY KEY, room integer NOT NULL, during int4range NOT NULL, CONSTRAINT booking_room_during_key UNIQUE (room, during WITHOUT OVERLAPS));
CREATE TABLE owner (id integer, site integer, UNIQUE (id, site));
CREATE TABLE stay (owner integer, site integer, room integer, during int4range, FOREIGN KEY (owner, site) REFERENCES owner (id, site) ON DELETE SET NULL (owner), FOREIGN KEY (room, PERIOD during) REFERENCES booking (room, PERIOD during));
