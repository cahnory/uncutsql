-- x is renamed under the CHECK that reads it; z is dropped with its CHECK.
CREATE TABLE r (w INT, y INT, CONSTRAINT xy CHECK (w < y));
