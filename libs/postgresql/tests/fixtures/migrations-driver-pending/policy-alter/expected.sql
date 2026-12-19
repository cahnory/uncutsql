BEGIN;
DROP POLICY p_gone ON public.docs;
ALTER POLICY p_check ON public.docs WITH CHECK (id > 5);
ALTER POLICY p_roles ON public.docs TO PUBLIC;
ALTER POLICY p_use ON public.docs USING (id > 10);
COMMIT;
