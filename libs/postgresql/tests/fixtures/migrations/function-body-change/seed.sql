-- P8: every row satisfies the CHECK under both bodies (33 * 3 = 99).
INSERT INTO t (a) SELECT generate_series(1, 33);
