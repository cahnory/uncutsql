CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  email VARCHAR NOT NULL UNIQUE,
  handle VARCHAR UNIQUE
);

CREATE TABLE memberships (
  account_id INTEGER,
  group_id INTEGER,
  joined DATE,
  PRIMARY KEY (account_id, group_id),
  UNIQUE (group_id, joined),
  UNIQUE (joined)
);

CREATE TABLE codes (
  PRIMARY KEY (code),
  code VARCHAR
);
