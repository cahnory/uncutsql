SELECT error('keep lost its rows') WHERE (SELECT count(*) FROM keep) <> 2;
INSERT INTO app.Account (id, email) VALUES (1, 'a@example.com');
INSERT INTO app."Order" (id, account, total) VALUES (10, 1, 150);
SELECT error('the views do not read the new tables') WHERE (SELECT count(*) FROM big_totals) <> 1;
