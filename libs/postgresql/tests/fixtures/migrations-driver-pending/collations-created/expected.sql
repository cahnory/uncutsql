BEGIN;
CREATE COLLATION public.icu_ci (PROVIDER = 'icu', LOCALE = 'und-u-ks-level2', DETERMINISTIC = false);
CREATE COLLATION public.libc_c (LC_COLLATE = 'C', LC_CTYPE = 'C');
ALTER TABLE public.t ADD COLUMN folded TEXT COLLATE icu_ci;
ALTER TABLE public.t ADD COLUMN plain TEXT COLLATE libc_c;
COMMIT;
