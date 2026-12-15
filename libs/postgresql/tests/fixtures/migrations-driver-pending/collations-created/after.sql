CREATE COLLATION icu_ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
CREATE COLLATION libc_c (lc_collate = 'C', lc_ctype = 'C');
CREATE TABLE t (
  id integer PRIMARY KEY,
  label text,
  folded text COLLATE icu_ci,
  plain text COLLATE libc_c
);
