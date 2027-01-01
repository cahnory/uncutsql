CREATE TABLE badges (
  id int NOT NULL PRIMARY KEY,
  nick varchar(40),
  FOREIGN KEY (nick) REFERENCES accounts (nickname)
);
