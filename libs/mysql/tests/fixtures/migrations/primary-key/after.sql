-- The key widens, appears and disappears; a column leaving the key becomes nullable again.
CREATE TABLE t (a INT, b INT NOT NULL, c INT, PRIMARY KEY (a, b));
CREATE TABLE n (a INT PRIMARY KEY, b INT);
CREATE TABLE d (a INT, b INT);
