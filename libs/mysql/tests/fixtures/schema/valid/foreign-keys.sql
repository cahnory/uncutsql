CREATE TABLE parents (
  id INT NOT NULL PRIMARY KEY,
  code CHAR(4) NOT NULL,
  UNIQUE (code)
);

CREATE TABLE children (
  id INT NOT NULL PRIMARY KEY,
  parent_id INT,
  parent_code CHAR(4),
  CONSTRAINT fk_parent FOREIGN KEY (parent_id) REFERENCES parents (id) ON DELETE CASCADE ON UPDATE RESTRICT,
  FOREIGN KEY child_code_idx (parent_code) REFERENCES parents (code) ON UPDATE SET NULL ON DELETE NO ACTION
);
