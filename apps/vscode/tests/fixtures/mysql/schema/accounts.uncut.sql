CREATE TABLE accounts (
  id int NOT NULL PRIMARY KEY,
  email varchar(320) NOT NULL
);

ALTER TABLE accounts ADD COLUMN nickname varchar(40);
