CREATE DATABASE IF NOT EXISTS app;

CREATE TABLE app.users (
  id INT NOT NULL PRIMARY KEY,
  `select` INT,
  `Mixed Case` VARCHAR(10)
);

CREATE TABLE IF NOT EXISTS app.sessions (
  user_id INT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES app.users (id)
);
