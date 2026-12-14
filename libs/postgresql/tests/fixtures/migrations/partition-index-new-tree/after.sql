CREATE TABLE unrelated (id integer PRIMARY KEY);
CREATE TABLE events (
  id integer NOT NULL,
  happened date NOT NULL,
  note text
) PARTITION BY RANGE (happened);
CREATE TABLE events_2025 PARTITION OF events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE INDEX events_note ON events (note);
CREATE INDEX events_id ON ONLY events (id);
CREATE INDEX events_2025_id ON events_2025 (id);
CREATE INDEX events_2026_id ON events_2026 (id);
ALTER INDEX events_id ATTACH PARTITION events_2025_id;
ALTER INDEX events_id ATTACH PARTITION events_2026_id;
