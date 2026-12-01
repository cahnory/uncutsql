-- Row 2: only `/*M!` executes; `/*m!` and a spaced `/* M!` are plain comments.
/*m! CREATE TABLE skipped_lower (a INT) */
/* M! CREATE TABLE skipped_spaced (a INT) */
CREATE TABLE notes (
  id INT PRIMARY KEY, # a hash comment
  body TEXT -- a dash comment
);
