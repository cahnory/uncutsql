BEGIN;
CREATE TABLE public.log (
  id INTEGER,
  a INTEGER
);
CREATE VIEW public.v AS SELECT id, a FROM public.t;
CREATE RULE t_log AS ON INSERT TO public.t DO ALSO INSERT INTO public.log (id, a) VALUES (new.id, new.a);
CREATE RULE t_skip AS ON DELETE TO public.t WHERE old.a < 0 DO INSTEAD NOTHING;
CREATE RULE t_two AS ON UPDATE TO public.t DO ALSO (INSERT INTO public.log (id, a) VALUES (old.id, old.a); NOTIFY t_changed);
CREATE RULE v_insert AS ON INSERT TO public.v DO INSTEAD INSERT INTO public.t (id, a) VALUES (new.id, new.a);
COMMIT;
