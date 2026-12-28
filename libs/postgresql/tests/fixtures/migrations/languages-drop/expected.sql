BEGIN;
DROP FUNCTION public.in_full() RESTRICT;
DROP LANGUAGE pl_full;
DROP LANGUAGE pl_plain;
DROP FUNCTION public.pl_validator(OID), public.pl_inline(INTERNAL), public.pl_handler() RESTRICT;
COMMIT;
