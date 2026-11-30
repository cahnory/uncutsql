CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, c VARCHAR(10), g INT AS (a + 1), KEY ia (a));
