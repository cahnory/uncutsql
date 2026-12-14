CREATE TABLE events (
  id integer NOT NULL,
  happened date NOT NULL,
  note text
) PARTITION BY RANGE (happened);
CREATE TABLE events_2025 PARTITION OF events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE INDEX events_note ON ONLY events (note);
CREATE INDEX events_2025_note ON events_2025 (note);
CREATE INDEX events_2026_note ON events_2026 (note);
ALTER INDEX events_note ATTACH PARTITION events_2025_note;
ALTER INDEX events_note ATTACH PARTITION events_2026_note;
