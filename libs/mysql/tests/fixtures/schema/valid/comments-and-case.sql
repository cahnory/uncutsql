-- Keywords in any case, comments between tokens.
create table if not exists `order` ( # the order table
  id int not null primary key, /* a block comment */
  total decimal(8, 2) default 0
) engine innodb, collate utf8mb4_bin;
