-- Row 23: since 12.1, CHECK and foreign-key names are scoped to their table, so two tables
-- may each declare the same name.
CREATE TABLE owners (id INT PRIMARY KEY);
CREATE TABLE cats (
  id INT PRIMARY KEY,
  owner INT NOT NULL,
  age INT NOT NULL,
  CONSTRAINT positive_age CHECK (age >= 0),
  CONSTRAINT owned_by FOREIGN KEY (owner) REFERENCES owners (id)
);
CREATE TABLE dogs (
  id INT PRIMARY KEY,
  owner INT NOT NULL,
  age INT NOT NULL,
  CONSTRAINT positive_age CHECK (age >= 0),
  CONSTRAINT owned_by FOREIGN KEY (owner) REFERENCES owners (id) ON DELETE CASCADE
);
