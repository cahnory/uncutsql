INSERT INTO audit.entry (id, previous, note) VALUES (1, NULL, 'first'), (2, 1, 'second');
INSERT INTO audit.tag (entry, tag) VALUES (1, 'a'), (2, 'b');
INSERT INTO keep (id, entry) VALUES (10, 1), (20, 2);
INSERT INTO archive (id) VALUES (10);
