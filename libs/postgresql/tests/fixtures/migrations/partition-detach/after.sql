CREATE TABLE events (
  id integer NOT NULL,
  happened date NOT NULL
) PARTITION BY RANGE (happened);
CREATE TABLE events_2025 PARTITION OF events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE events_2026 (
  id integer NOT NULL,
  happened date NOT NULL
);
