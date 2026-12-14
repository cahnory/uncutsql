CREATE TABLE ledger (id integer, note text STORAGE EXTERNAL COMPRESSION pglz, memo text, price numeric(12, 2) STORAGE EXTERNAL, amount bigint);
ALTER TABLE ledger ALTER note SET STATISTICS 500;
ALTER TABLE ledger ALTER memo SET (n_distinct = 10);
