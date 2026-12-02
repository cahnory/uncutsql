INSERT INTO t (a, r) SELECT n, n FROM generate_series(1, 200) AS s(n);
