CREATE TABLE ledger (id integer, note varchar(40) STORAGE EXTERNAL COMPRESSION pglz, memo varchar(100) STORAGE MAIN, price numeric(8, 2) STORAGE EXTERNAL, amount integer STORAGE PLAIN);
ALTER TABLE ledger ALTER note SET STATISTICS 500;
ALTER TABLE ledger ALTER memo SET (n_distinct = 10);
