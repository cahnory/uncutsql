BEGIN;
CREATE FUNCTION public.pl_handler() RETURNS LANGUAGE_HANDLER LANGUAGE c AS $$$libdir/plpgsql$$, $$plpgsql_call_handler$$;
CREATE FUNCTION public.pl_inline(INTERNAL) RETURNS VOID LANGUAGE c AS $$$libdir/plpgsql$$, $$plpgsql_inline_handler$$;
CREATE FUNCTION public.pl_validator(OID) RETURNS VOID LANGUAGE c AS $$$libdir/plpgsql$$, $$plpgsql_validator$$;
CREATE TRUSTED LANGUAGE pl_full HANDLER public.pl_handler INLINE public.pl_inline VALIDATOR public.pl_validator;
CREATE FUNCTION public.in_full() RETURNS INTEGER LANGUAGE pl_full AS $$ BEGIN RETURN 1; END $$;
CREATE LANGUAGE pl_plain HANDLER public.pl_handler;
COMMIT;
