-- Plain, unique, partial, collated and expression indexes.
CREATE TABLE documents (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  slug TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);

CREATE INDEX documents_updated ON documents(updated_at DESC, id);
CREATE UNIQUE INDEX documents_slug ON documents(slug COLLATE NOCASE);
CREATE INDEX documents_published ON documents(title) WHERE published = 1;
CREATE UNIQUE INDEX documents_title ON documents(lower(title)) WHERE published <> 0;
