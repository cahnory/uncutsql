INSERT INTO parent (id, code, label) VALUES (1, 'a', 'one'), (2, 'b', 'two');
INSERT INTO child (id, parent, code, amount, tag, other)
VALUES (1, 1, 'a', 5, 'x', 10), (2, 2, 'b', 6, 'y', 20);
