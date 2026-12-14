CREATE TABLE room (id integer PRIMARY KEY, label text);
CREATE TABLE booking (id integer PRIMARY KEY, room integer NOT NULL, during int4range NOT NULL, CONSTRAINT booking_room_key UNIQUE (room));
CREATE TABLE owner (id integer, site integer, UNIQUE (id, site));
CREATE TABLE stay (owner integer, site integer, FOREIGN KEY (owner, site) REFERENCES owner (id, site) ON DELETE SET NULL);
