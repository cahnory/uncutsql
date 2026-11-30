CREATE TABLE r (x INT, y INT, z INT, CONSTRAINT xy CHECK (x < y), CHECK (z > 0));
