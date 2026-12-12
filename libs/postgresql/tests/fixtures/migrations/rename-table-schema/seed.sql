INSERT INTO a.item (name) VALUES ('x'), ('y');
INSERT INTO a.ticket DEFAULT VALUES;
INSERT INTO b.link (item, ticket) VALUES (1, 1);
