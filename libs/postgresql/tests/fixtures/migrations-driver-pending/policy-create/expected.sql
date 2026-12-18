BEGIN;
ALTER TABLE public.docs ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.members (
  name TEXT
);
CREATE POLICY p_all ON public.docs USING (owner_name = CURRENT_USER);
CREATE POLICY p_read ON public.docs AS RESTRICTIVE FOR SELECT USING (EXISTS (SELECT 1 FROM public.members WHERE members.name = docs.owner_name));
CREATE POLICY p_write ON public.docs FOR INSERT WITH CHECK (id > 0);
COMMIT;
