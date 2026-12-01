CREATE TABLE parents (id INTEGER PRIMARY KEY);
CREATE TABLE children (
  parent_id INTEGER,
  FOREIGN KEY (parent_id) REFERENCES parents (id) ON DELETE RESTRICT
);
