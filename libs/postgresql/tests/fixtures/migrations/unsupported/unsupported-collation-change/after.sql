CREATE COLLATION folded (provider = icu, locale = 'en-US');
CREATE TABLE t (label text COLLATE folded);
