-- Each query returns one row whose `ok` is 1 when the seeded rows survived.
SELECT COUNT(*) = 1 AS ok FROM invoices WHERE a = 5 AND p_id = 1;
