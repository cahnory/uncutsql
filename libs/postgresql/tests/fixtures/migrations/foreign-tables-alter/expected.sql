BEGIN;
ALTER FOREIGN TABLE public.ft DROP COLUMN old;
ALTER FOREIGN TABLE public.ft ADD extra INTEGER OPTIONS (column_name 'e');
ALTER FOREIGN TABLE public.ft ALTER COLUMN id TYPE BIGINT;
ALTER FOREIGN TABLE public.ft ALTER COLUMN id OPTIONS (DROP keep, SET column_name 'b', ADD added 'y');
ALTER FOREIGN TABLE public.ft OPTIONS (DROP extra, SET schema_name 'c', ADD added 'z');
ALTER FOREIGN TABLE public.ft ADD CONSTRAINT ft_extra CHECK (extra > 0);
COMMIT;
