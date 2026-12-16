BEGIN;
DROP COLLATION public.shifting;
DROP COLLATION public.icu_loc;
CREATE COLLATION public.icu_loc (PROVIDER = 'icu', LOCALE = 'en-US', DETERMINISTIC = false);
CREATE COLLATION public.shifting (LC_COLLATE = 'POSIX', LC_CTYPE = 'POSIX');
COMMIT;
