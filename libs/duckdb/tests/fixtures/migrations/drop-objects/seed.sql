INSERT INTO keep (a) VALUES (1);
INSERT INTO app.parent (id) VALUES (1);
INSERT INTO app.child (id, parent) VALUES (1, 1);
INSERT INTO app.grandchild (child, note) VALUES (1, 'x');
INSERT INTO audit (id) VALUES (1);
