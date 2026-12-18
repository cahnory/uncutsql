BEGIN;
DROP RULE r_gone ON public.t;
CREATE OR REPLACE RULE r_change AS ON INSERT TO public.t WHERE new.a > 0 DO ALSO INSERT INTO public.log (id, a) VALUES (new.id, new.a * 2);
CREATE OR REPLACE RULE r_event AS ON UPDATE TO public.t DO INSTEAD NOTHING;
CREATE RULE r_new AS ON DELETE TO public.t DO ALSO NOTIFY t_deleted;
COMMIT;
