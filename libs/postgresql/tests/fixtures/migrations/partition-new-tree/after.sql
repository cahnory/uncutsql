CREATE TABLE unrelated (id integer PRIMARY KEY);
CREATE TABLE events (
  id integer,
  happened date,
  note text,
  PRIMARY KEY (id, happened)
) PARTITION BY RANGE (happened);
CREATE TABLE events_2025 PARTITION OF events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE events_2026 PARTITION OF events (note WITH OPTIONS DEFAULT 'none')
  FOR VALUES FROM ('2026-01-01') TO ('2027-01-01') PARTITION BY LIST (id);
CREATE TABLE events_2026_a PARTITION OF events_2026 FOR VALUES IN (1, 2);
