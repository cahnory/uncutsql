-- WARNING: Function public.f(integer) is dropped and created: privileges and ownership set outside uncutsql are lost
BEGIN;
DROP FUNCTION public.f(INTEGER) RESTRICT;
CREATE FUNCTION public.f(x INTEGER) RETURNS BIGINT LANGUAGE sql AS $$select 1$$;
SECURITY LABEL FOR 'dummy' ON FUNCTION public.f(INTEGER) IS 'classified';
COMMIT;