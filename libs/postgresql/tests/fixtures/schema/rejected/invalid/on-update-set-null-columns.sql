-- A column list after SET NULL is only supported for ON DELETE.
CREATE TABLE p (a integer PRIMARY KEY);
CREATE TABLE c (a integer, FOREIGN KEY (a) REFERENCES p ON UPDATE SET NULL (a));
