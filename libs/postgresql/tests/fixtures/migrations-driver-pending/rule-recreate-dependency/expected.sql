-- WARNING: Function public.bump(integer) is dropped and created: its owner and privileges are written again as the schema files declare them
BEGIN;
DROP RULE r_view ON public.audit;
DROP RULE r_function ON public.t;
DROP RULE r_retype ON public.t;
DROP FUNCTION public.bump(INTEGER) RESTRICT;
CREATE FUNCTION public.bump(INTEGER) RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$SELECT $1 + 1$$;
ALTER TABLE public.log ALTER COLUMN a TYPE BIGINT USING a::BIGINT;
CREATE OR REPLACE VIEW public.v AS SELECT id, a, id + a AS total FROM public.t;
CREATE RULE r_view AS ON INSERT TO public.audit DO ALSO INSERT INTO public.log (id) SELECT id FROM public.v;
CREATE RULE r_function AS ON DELETE TO public.t DO ALSO INSERT INTO public.log (id, a) VALUES (old.id, public.bump(old.a));
ALTER TABLE public.t DISABLE RULE r_function;
CREATE RULE r_retype AS ON INSERT TO public.t DO ALSO INSERT INTO public.log (id, a) VALUES (new.id, new.a);
COMMIT;
