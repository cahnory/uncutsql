BEGIN;
CREATE INDEX events_note ON ONLY public.events (note);
CREATE INDEX events_2025_note ON public.events_2025 (note);
CREATE INDEX events_2026_note ON public.events_2026 (note);
ALTER INDEX public.events_note ATTACH PARTITION public.events_2025_note;
ALTER INDEX public.events_note ATTACH PARTITION public.events_2026_note;
COMMIT;
