-- Indexes: column-attribute, table-level and CREATE INDEX forms, prefix and functional key
-- parts, ASC/DESC, and the derived names of unnamed UNIQUE keys (email, email_2, email_3).
CREATE TABLE accounts (
  id INT NOT NULL PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  handle VARCHAR(64) NOT NULL,
  region CHAR(2),
  score INT,
  UNIQUE (email, region),
  UNIQUE KEY (email(16) DESC, id),
  INDEX by_region (region ASC, score DESC)
);

CREATE UNIQUE INDEX handle_lower ON accounts ((lower(handle)));
CREATE INDEX by_score ON accounts (score DESC, handle(8) ASC);
create index By_Total on accounts ((score * 2) desc);
