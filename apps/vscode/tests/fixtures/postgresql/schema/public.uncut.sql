CREATE TABLE Users (
  ID integer PRIMARY KEY,
  account integer REFERENCES APP.ACCOUNTS (Id)
);
