CREATE TABLE ledger (id integer, note text, memo text STORAGE MAIN COMPRESSION pglz, tag varchar(10), other text);
ALTER TABLE ledger ALTER memo SET STATISTICS 300;
ALTER TABLE ledger ALTER tag SET STATISTICS 100;
ALTER TABLE ledger ALTER other SET STATISTICS 70;
ALTER TABLE ledger ALTER other SET (n_distinct = 8);
