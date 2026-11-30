-- Tables with column and table constraints, foreign keys and table options.
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT DEFAULT 'anonymous' CHECK (length(display_name) > 0),
  balance REAL NOT NULL DEFAULT 0.0,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE memberships (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  team TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  PRIMARY KEY (account_id, team)
) WITHOUT ROWID;

CREATE TABLE measurements (
  id INTEGER PRIMARY KEY,
  value REAL NOT NULL,
  unit TEXT NOT NULL,
  label TEXT AS (value || ' ' || unit) VIRTUAL,
  CONSTRAINT positive CHECK (value >= 0)
) STRICT;
