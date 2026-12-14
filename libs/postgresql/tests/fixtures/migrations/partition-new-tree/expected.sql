BEGIN;
CREATE TABLE public.events (
  id INTEGER CONSTRAINT events_id_not_null NOT NULL,
  happened DATE CONSTRAINT events_happened_not_null NOT NULL,
  note TEXT,
  CONSTRAINT events_pkey PRIMARY KEY (id, happened)
) PARTITION BY RANGE (happened);
CREATE TABLE public.events_2025 PARTITION OF public.events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE public.events_2026 PARTITION OF public.events (
  note WITH OPTIONS DEFAULT 'none'
) FOR VALUES FROM ('2026-01-01') TO ('2027-01-01') PARTITION BY LIST (id);
CREATE TABLE public.events_2026_a PARTITION OF public.events_2026 (
  note WITH OPTIONS DEFAULT 'none'
) FOR VALUES IN (1, 2);
COMMIT;
