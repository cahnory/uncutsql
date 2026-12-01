-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: CHECK invoices_chk_keep of invoices is recreated as orders_chk_keep, since the server cannot rename a constraint; its rows are checked again.
RENAME TABLE orders TO invoices;
ALTER TABLE invoices DROP CHECK invoices_chk_keep, ADD CONSTRAINT orders_chk_keep CHECK (a <> 50);
