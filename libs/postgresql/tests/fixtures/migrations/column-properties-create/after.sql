CREATE TABLE ledger (id integer, note text STORAGE EXTERNAL COMPRESSION pglz, tag varchar(10));
ALTER TABLE ledger ALTER note SET STATISTICS 500;
ALTER TABLE ledger ALTER tag SET (n_distinct = 100);
CREATE TABLE audit (id integer, body text STORAGE MAIN COMPRESSION pglz, tag varchar(10));
ALTER TABLE audit ALTER body SET STATISTICS 200;
ALTER TABLE audit ALTER body SET (n_distinct = -0.5);
