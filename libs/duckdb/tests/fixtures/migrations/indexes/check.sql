SELECT error('t lost rows') WHERE (SELECT count(*) FROM t WHERE lower(b) IN ('one', 'two')) <> 2;
