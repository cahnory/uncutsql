-- The three default forms: a literal, now, and an expression. DEFAULT 1 and DEFAULT (1) differ.
CREATE TABLE events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  starts_at DATETIME NOT NULL DEFAULT NOW(),
  local_at DATETIME(6) DEFAULT LOCALTIMESTAMP(6) ON UPDATE NOW(6),
  local_time DATETIME DEFAULT LOCALTIME,
  stamped_at TIMESTAMP(2) NULL DEFAULT CURRENT_TIMESTAMP(2),
  priority INT NOT NULL DEFAULT 1,
  weight INT NOT NULL DEFAULT (1),
  label VARCHAR(20) DEFAULT (concat('x', 'y')),
  payload JSON DEFAULT (JSON_OBJECT()),
  body TEXT DEFAULT ('none'),
  PRIMARY KEY (id)
);
