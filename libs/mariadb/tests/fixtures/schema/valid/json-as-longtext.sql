-- Row 9: the declaration the JSON rejection suggests, which MariaDB's JSON alias stands for.
CREATE TABLE documents (
  id INT PRIMARY KEY,
  body LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
  CONSTRAINT body_is_json CHECK (json_valid(body))
);
