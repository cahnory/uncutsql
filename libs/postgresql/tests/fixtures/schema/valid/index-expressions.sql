-- Expression, function-call and partial indexes.
CREATE TABLE users (
  id bigint GENERATED ALWAYS AS IDENTITY,
  email text NOT NULL,
  nickname text,
  deleted_at timestamp with time zone,
  score integer
);
CREATE UNIQUE INDEX users_email ON users (lower(email)) WHERE deleted_at IS NULL;
CREATE INDEX users_score ON users ((score * 2 + 1) DESC, (id));
CREATE INDEX users_names ON users (coalesce(nickname, email) COLLATE "C", (email || '!'));
CREATE INDEX users_cast ON users (CAST(score AS text), (nickname COLLATE "C"));
CREATE INDEX users_active ON users (id) WHERE score > 0 AND (nickname IS NOT NULL OR email LIKE '%@example.com');
