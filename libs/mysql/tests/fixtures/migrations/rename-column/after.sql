CREATE TABLE t (id INT PRIMARY KEY, b2 INT, total INT, c VARCHAR(10), g INT AS (total + 1), KEY ia (total));
