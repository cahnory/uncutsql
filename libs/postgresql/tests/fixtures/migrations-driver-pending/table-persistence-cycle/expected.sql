BEGIN;
ALTER TABLE public.a DROP CONSTRAINT a_other_fkey;
ALTER TABLE public.b DROP CONSTRAINT b_other_fkey;
ALTER TABLE public.a SET UNLOGGED;
ALTER TABLE public.b SET UNLOGGED;
ALTER TABLE public.a ADD CONSTRAINT a_other_fkey FOREIGN KEY (other) REFERENCES public.b (id);
ALTER TABLE public.b ADD CONSTRAINT b_other_fkey FOREIGN KEY (other) REFERENCES public.a (id);
COMMIT;
