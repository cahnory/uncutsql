CREATE TABLE event (id integer PRIMARY KEY, kind text, at timestamp);
CREATE INDEX event_kind ON event (kind);
CREATE INDEX event_at ON event (at DESC NULLS LAST, kind);
CREATE UNIQUE INDEX event_kind_at ON event (lower(kind), at) WHERE kind IS NOT NULL;
