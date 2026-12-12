BEGIN;
ALTER TABLE public.parent DROP CONSTRAINT parent_code_key;
ALTER TABLE public.parent ADD CONSTRAINT parent_code_key UNIQUE (code) DEFERRABLE;
ALTER TABLE public.child ADD CONSTRAINT child_parent_fkey FOREIGN KEY (parent_id) REFERENCES public.parent (id);
CREATE TRIGGER touch_child BEFORE UPDATE ON public.child FOR EACH ROW EXECUTE FUNCTION public.touch();
ALTER TABLE public.parent DISABLE TRIGGER ALL;
ALTER TABLE public.child DISABLE TRIGGER ALL;
ALTER TABLE public.child ENABLE TRIGGER USER;
COMMIT;
