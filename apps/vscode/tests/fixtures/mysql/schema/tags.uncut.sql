CREATE TABLE tags (
  id int NOT NULL PRIMARY KEY,
  owner int,
  FOREIGN KEY (owner) REFERENCES nowhere (id)
);
