CREATE COLLATION shifting (lc_collate = 'POSIX', lc_ctype = 'POSIX');
CREATE COLLATION icu_loc (provider = icu, locale = 'en-US', deterministic = false);
CREATE COLLATION used_c (lc_collate = 'C', lc_ctype = 'C');
CREATE TABLE t (id integer PRIMARY KEY, label text COLLATE used_c);
