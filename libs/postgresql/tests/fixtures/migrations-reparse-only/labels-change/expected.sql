BEGIN;
SECURITY LABEL FOR 'dummy' ON TABLE public.t IS 'unclassified';
COMMIT;