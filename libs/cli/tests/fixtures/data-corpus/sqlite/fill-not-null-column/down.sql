-- uncutsql-decisions: {"decisions":[{"column":"slug","id":"[\"[\\\"main\\\",null,\\\"posts\\\"]\",\"slug\"]","resolution":{"action":"drop"},"table":{"catalog":"main","name":"posts"}}],"version":1}
BEGIN;
CREATE TABLE posts_new (id integer NOT NULL PRIMARY KEY, title text NOT NULL);
INSERT INTO posts_new (id, title) SELECT id, title FROM posts;
DROP TABLE posts;
ALTER TABLE posts_new RENAME TO posts;
COMMIT;
