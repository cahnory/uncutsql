-- The unnamed CHECK of t is named t_chk_1, which u declares.
CREATE TABLE t (a INT CHECK (a > 0));
CREATE TABLE u (b INT, CONSTRAINT t_chk_1 CHECK (b > 0));
