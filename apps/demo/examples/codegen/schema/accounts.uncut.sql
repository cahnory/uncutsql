CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  display_name TEXT GENERATED ALWAYS AS (lower(email)) STORED
) STRICT;
