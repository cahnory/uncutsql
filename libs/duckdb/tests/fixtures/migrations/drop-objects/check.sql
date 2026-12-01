SELECT error('keep lost its rows') WHERE (SELECT count(*) FROM kept) <> 1;
