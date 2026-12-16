CREATE COLLATION folded (provider = icu, locale = 'und');
CREATE TABLE t (label text COLLATE folded);
