SELECT error('w does not read the replaced v') WHERE (SELECT count(*) FROM w) <> 1;
