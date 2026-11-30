INSERT INTO account (id, email, score, nickname, legacy, note)
VALUES (1, 'a@example.com', 5, 'ada', 'x', 'first'), (2, 'b@example.com', 7, 'bob', NULL, 'second');
INSERT INTO login (account, at) VALUES (1, 10), (2, 20);
