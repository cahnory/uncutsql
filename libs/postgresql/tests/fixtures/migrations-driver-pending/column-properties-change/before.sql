CREATE TABLE ledger (id integer, note text STORAGE EXTERNAL COMPRESSION pglz, memo text, tag varchar(10), other text);
ALTER TABLE ledger ALTER note SET STATISTICS 500;
ALTER TABLE ledger ALTER tag SET (n_distinct = 100);
ALTER TABLE ledger ALTER other SET STATISTICS 50;
ALTER TABLE ledger ALTER other SET (n_distinct = 5);
