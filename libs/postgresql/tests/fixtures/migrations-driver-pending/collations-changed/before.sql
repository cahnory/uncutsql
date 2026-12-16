CREATE COLLATION shifting (lc_collate = 'C', lc_ctype = 'C');
CREATE COLLATION icu_loc (provider = icu, locale = 'und');
CREATE COLLATION used_c (lc_collate = 'C', lc_ctype = 'C');
CREATE TABLE t (id integer PRIMARY KEY, label text COLLATE used_c);
