BEGIN;
ALTER VIEW public.names SET (security_invoker = true);
ALTER VIEW public.names RESET (security_barrier);
ALTER VIEW public.priced SET (check_option = cascaded);
ALTER VIEW public.both_options RESET (security_barrier);
COMMIT;
