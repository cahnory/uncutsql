CREATE TABLE events (
  id integer NOT NULL,
  happened date NOT NULL,
  note text DEFAULT 'none',
  CONSTRAINT events_id_positive CHECK (id > 0)
) PARTITION BY RANGE (happened);
CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')
  PARTITION BY LIST (id);
CREATE TABLE events_2026_a PARTITION OF events_2026 FOR VALUES IN (1, 2);
