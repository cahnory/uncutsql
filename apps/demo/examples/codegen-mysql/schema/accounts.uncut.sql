CREATE TABLE accounts (
  id int UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  public_id char(36) NOT NULL DEFAULT (uuid()) UNIQUE,
  initial char(0) NOT NULL DEFAULT '',
  email varchar(320) NOT NULL UNIQUE,
  display_name varchar(320) GENERATED ALWAYS AS (lower(email)) STORED,
  active boolean NOT NULL DEFAULT TRUE,
  plan enum('free', 'pro') NOT NULL DEFAULT 'free',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
