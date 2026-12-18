-- WARNING: Dropping column public.docs.body removes its data.
BEGIN;
DROP POLICY p_cmd ON public.docs;
DROP POLICY p_col ON public.docs;
DROP POLICY p_drop_check ON public.docs;
DROP POLICY p_fn ON public.docs;
DROP POLICY p_kind ON public.docs;
CREATE FUNCTION public.visible(n BIGINT) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$ SELECT n > 0 $$;
ALTER TABLE public.docs DROP COLUMN body;
DROP FUNCTION public.visible(INTEGER) RESTRICT;
CREATE POLICY p_cmd ON public.docs FOR DELETE USING (id > 0);
CREATE POLICY p_col ON public.docs USING (owner_name IS NOT NULL);
CREATE POLICY p_drop_check ON public.docs USING (id > 0);
CREATE POLICY p_fn ON public.docs USING (public.visible(id));
CREATE POLICY p_kind ON public.docs AS RESTRICTIVE USING (id > 0);
COMMIT;
