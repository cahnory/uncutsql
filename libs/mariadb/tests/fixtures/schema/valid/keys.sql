-- Row 17: column key parts with prefixes and directions, without functional key parts.
CREATE TABLE customers (
  id INT NOT NULL,
  email VARCHAR(255) NOT NULL,
  first_name VARCHAR(100),
  last_name VARCHAR(100),
  CONSTRAINT pk_customers PRIMARY KEY (id),
  CONSTRAINT uq_email UNIQUE KEY (email),
  UNIQUE INDEX name_idx (last_name(20), first_name(20) DESC),
  INDEX by_last (last_name ASC),
  KEY by_email (email(16) DESC)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;
CREATE INDEX by_first ON customers (first_name DESC, id);
