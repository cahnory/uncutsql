BEGIN;
ALTER VIEW public.names RESET (security_barrier, security_invoker);
ALTER VIEW public.priced RESET (check_option);
COMMIT;
