CREATE TABLE customers (
  id INT NOT NULL,
  email VARCHAR(255) NOT NULL,
  first_name VARCHAR(100),
  last_name VARCHAR(100),
  CONSTRAINT pk_customers PRIMARY KEY (id),
  CONSTRAINT uq_email UNIQUE KEY (email),
  UNIQUE INDEX name_idx (last_name(20), first_name(20) DESC),
  INDEX by_last (last_name ASC),
  KEY by_lower ((lower(email)))
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;

CREATE TABLE tags (
  code CHAR(8) NOT NULL KEY,
  weight INT UNIQUE
) ENGINE InnoDB, COLLATE utf8mb4_bin;
