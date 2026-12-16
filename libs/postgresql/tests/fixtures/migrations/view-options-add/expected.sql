BEGIN;
ALTER VIEW public.names SET (security_barrier = true, security_invoker = true);
ALTER VIEW public.priced SET (check_option = local);
CREATE VIEW public.fresh WITH (security_invoker = true) AS SELECT id FROM public.item WHERE id > 1 WITH CASCADED CHECK OPTION;
COMMIT;
