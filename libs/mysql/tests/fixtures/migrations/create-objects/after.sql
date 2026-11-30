CREATE TABLE existing (id INT PRIMARY KEY, label VARCHAR(20));
CREATE DATABASE app CHARACTER SET latin1 COLLATE latin1_bin;
CREATE TABLE app.person (
  id INT PRIMARY KEY,
  name VARCHAR(40) NOT NULL DEFAULT 'anonymous',
  UNIQUE (name)
);
CREATE TABLE app.account (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  owner INT NOT NULL,
  email VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin CHECK (email <> ''),
  parent BIGINT,
  FOREIGN KEY (owner) REFERENCES person (id) ON DELETE CASCADE,
  CONSTRAINT account_parent FOREIGN KEY parent_idx (parent) REFERENCES account (id),
  CHECK (owner > 0)
);
CREATE TABLE ledger (
  id INT PRIMARY KEY,
  existing_id INT,
  amount DECIMAL(8, 2) NOT NULL DEFAULT 0,
  FOREIGN KEY (existing_id) REFERENCES existing (id),
  CONSTRAINT positive CHECK (amount >= 0)
);
CREATE VIEW app.named AS SELECT a.id, p.name FROM app.account a JOIN app.person p ON p.id = a.owner;
CREATE VIEW app.named_ids AS SELECT id FROM app.named;
CREATE VIEW labels AS SELECT label FROM existing;
