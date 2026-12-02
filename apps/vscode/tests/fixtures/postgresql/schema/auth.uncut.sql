-- Managed outside this project: only declared so references and completion can use it.
DECLARE EXTERNAL TABLE auth.identities (
  id integer PRIMARY KEY,
  email text
);
