BEGIN;
COMMENT ON TABLE public.t IS 'a table';
SECURITY LABEL FOR 'dummy' ON COLUMN public.t.a IS 'secret';
SECURITY LABEL ON SCHEMA public IS 'open';
SECURITY LABEL FOR 'dummy' ON TABLE public.t IS 'classified';
COMMIT;