-- WARNING: Function public.f(integer) is dropped and created: its owner and privileges are written again as the schema files declare them
BEGIN;
DROP FUNCTION public.f(INTEGER) RESTRICT;
CREATE FUNCTION public.f(x INTEGER) RETURNS BIGINT LANGUAGE sql AS $$select 1$$;
SECURITY LABEL FOR 'dummy' ON FUNCTION public.f(INTEGER) IS 'classified';
COMMIT;