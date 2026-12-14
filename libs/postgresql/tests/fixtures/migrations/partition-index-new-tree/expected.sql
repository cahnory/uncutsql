BEGIN;
CREATE TABLE public.events (
  id INTEGER CONSTRAINT events_id_not_null NOT NULL,
  happened DATE CONSTRAINT events_happened_not_null NOT NULL,
  note TEXT
) PARTITION BY RANGE (happened);
CREATE TABLE public.events_2025 PARTITION OF public.events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE public.events_2026 PARTITION OF public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE INDEX events_note ON public.events (note);
CREATE INDEX events_id ON ONLY public.events (id);
CREATE INDEX events_2025_id ON public.events_2025 (id);
CREATE INDEX events_2026_id ON public.events_2026 (id);
ALTER INDEX public.events_id ATTACH PARTITION public.events_2025_id;
ALTER INDEX public.events_id ATTACH PARTITION public.events_2026_id;
COMMIT;
