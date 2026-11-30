-- MySQL 8.4 parses and ignores inline REFERENCES: no foreign key is created.
CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE c (p_id INT REFERENCES p (id));
