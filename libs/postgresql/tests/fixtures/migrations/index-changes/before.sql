CREATE TABLE event (id integer PRIMARY KEY, kind text, at timestamp);
CREATE INDEX event_kind ON event (kind);
CREATE INDEX event_at ON event (at);
CREATE INDEX event_old ON event (id) WHERE at IS NULL;
