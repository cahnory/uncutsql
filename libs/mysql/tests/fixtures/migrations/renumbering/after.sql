-- The first unnamed CHECK and foreign key go: t_chk_2 and t_ibfk_2 become t_chk_1 and t_ibfk_1,
-- and the supporting index x is no longer needed.
CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE t (a INT, b INT CHECK (b > 0), x INT, y INT, FOREIGN KEY (y) REFERENCES p (id));
