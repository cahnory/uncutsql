ALTER TABLE accounts ADD COLUMN nickname varchar(40), ADD UNIQUE INDEX accounts_nickname (nickname);
