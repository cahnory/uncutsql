CREATE TABLE a (x integer);
CREATE TABLE b (x integer);
CREATE VIEW v AS SELECT j.x FROM (a JOIN b USING (x)) AS j;
