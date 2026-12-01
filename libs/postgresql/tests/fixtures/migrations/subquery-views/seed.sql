INSERT INTO customer (id, name) VALUES (1, 'ann'), (2, 'bob'), (3, 'cy');
INSERT INTO orders (id, customer_id, total) VALUES (1, 1, 10), (2, 2, 20);
INSERT INTO banned (customer_id) VALUES (2);
