// Statements under `SET search_path TO app, public` and the same statements written with schemas, for
// `search-path.test.ts` (replay) and `native/session-settings.ts` (the engine).

/** The objects the statements name. */
export const setup = `
CREATE SCHEMA app;
CREATE TYPE app.mood AS ENUM ('ok', 'sad');
CREATE TYPE app.pair AS (x integer, y integer);
CREATE DOMAIN app.positive AS integer CHECK (VALUE > 0);
CREATE TYPE app.span AS RANGE (subtype = integer);
CREATE TABLE app.users (id serial PRIMARY KEY, name text, mood app.mood, score integer);
CREATE TABLE app.posts (id integer PRIMARY KEY, author integer REFERENCES app.users (id), body text);
CREATE TABLE app.parted (k integer NOT NULL, v integer) PARTITION BY LIST (k);
CREATE TABLE app.part1 (k integer NOT NULL, v integer);
CREATE SEQUENCE app.counter;
CREATE INDEX posts_body ON app.posts (body);
CREATE VIEW app.names AS SELECT name FROM app.users;
CREATE MATERIALIZED VIEW app.scores AS SELECT id, score FROM app.users;
CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE FUNCTION app.twice(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT $1 * 2';
CREATE TRIGGER touched BEFORE UPDATE ON app.users FOR EACH ROW EXECUTE FUNCTION app.touch();
CREATE RULE quiet AS ON DELETE TO app.part1 DO INSTEAD NOTHING;
CREATE POLICY own ON app.posts USING (true);
CREATE STATISTICS app.stats ON id, author FROM app.posts;
CREATE TABLE public.shared (id integer PRIMARY KEY, name text);
`;

/** Each statement without schemas, then with them. */
export const statements: readonly (readonly [written: string, qualified: string])[] = [
  // Creations.
  [
    "CREATE TABLE t (id serial PRIMARY KEY, m mood DEFAULT 'ok', p positive, s span, q pair[], c text DEFAULT 'a'::text, r integer REFERENCES posts, FOREIGN KEY (r) REFERENCES users (id))",
    "CREATE TABLE app.t (id serial PRIMARY KEY, m app.mood DEFAULT 'ok', p app.positive, s app.span, q app.pair[], c text DEFAULT 'a'::text, r integer REFERENCES app.posts, FOREIGN KEY (r) REFERENCES app.users (id))",
  ],
  [
    "CREATE TABLE users2 (LIKE users INCLUDING ALL)",
    "CREATE TABLE app.users2 (LIKE app.users INCLUDING ALL)",
  ],
  [
    "CREATE TABLE kid (extra integer) INHERITS (part1, shared)",
    "CREATE TABLE app.kid (extra integer) INHERITS (app.part1, public.shared)",
  ],
  [
    "CREATE TABLE part2 PARTITION OF parted FOR VALUES IN (2)",
    "CREATE TABLE app.part2 PARTITION OF app.parted FOR VALUES IN (2)",
  ],
  ["CREATE TABLE typed OF pair", "CREATE TABLE app.typed OF app.pair"],
  [
    "CREATE TABLE copy AS SELECT id, name FROM users",
    "CREATE TABLE app.copy AS SELECT id, name FROM app.users",
  ],
  ["SELECT id, name INTO copy FROM users", "SELECT id, name INTO app.copy FROM app.users"],
  [
    "CREATE TEMP TABLE tmp (m mood, LIKE posts)",
    "CREATE TEMP TABLE tmp (m app.mood, LIKE app.posts)",
  ],
  [
    "CREATE VIEW v AS SELECT u.name, s.name AS other FROM users u JOIN shared s USING (id)",
    "CREATE VIEW app.v AS SELECT u.name, s.name AS other FROM app.users u JOIN public.shared s USING (id)",
  ],
  [
    "CREATE MATERIALIZED VIEW mv AS SELECT count(*) AS n FROM posts",
    "CREATE MATERIALIZED VIEW app.mv AS SELECT count(*) AS n FROM app.posts",
  ],
  ["CREATE SEQUENCE q OWNED BY users.score", "CREATE SEQUENCE app.q OWNED BY app.users.score"],
  [
    "CREATE INDEX i ON users (name, lower(name)) WHERE mood = 'ok'",
    "CREATE INDEX i ON app.users (name, lower(name)) WHERE mood = 'ok'",
  ],
  ["CREATE TYPE e AS ENUM ('a')", "CREATE TYPE app.e AS ENUM ('a')"],
  ["CREATE TYPE c AS (m mood)", "CREATE TYPE app.c AS (m app.mood)"],
  [
    "CREATE TYPE r AS RANGE (subtype = positive, multirange_type_name = mr)",
    "CREATE TYPE app.r AS RANGE (subtype = app.positive, multirange_type_name = app.mr)",
  ],
  [
    "CREATE DOMAIN d AS positive CHECK (VALUE < 10)",
    "CREATE DOMAIN app.d AS app.positive CHECK (VALUE < 10)",
  ],
  [
    "CREATE FUNCTION f(a mood, b users.name%TYPE) RETURNS SETOF pair LANGUAGE plpgsql AS 'BEGIN END'",
    "CREATE FUNCTION app.f(a app.mood, b app.users.name%TYPE) RETURNS SETOF app.pair LANGUAGE plpgsql AS 'BEGIN END'",
  ],
  [
    "CREATE FUNCTION g() RETURNS bigint LANGUAGE sql BEGIN ATOMIC SELECT count(*) FROM posts; END",
    "CREATE FUNCTION app.g() RETURNS bigint LANGUAGE sql BEGIN ATOMIC SELECT count(*) FROM app.posts; END",
  ],
  ['CREATE COLLATION col FROM "C"', 'CREATE COLLATION app.col FROM "C"'],
  [
    "CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = int4eq)",
    "CREATE OPERATOR app.=== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = int4eq)",
  ],
  ["CREATE OPERATOR FAMILY fam USING btree", "CREATE OPERATOR FAMILY app.fam USING btree"],
  [
    "CREATE TEXT SEARCH CONFIGURATION ts (COPY = pg_catalog.simple)",
    "CREATE TEXT SEARCH CONFIGURATION app.ts (COPY = pg_catalog.simple)",
  ],
  [
    "CREATE STATISTICS st ON id, body FROM posts",
    "CREATE STATISTICS app.st ON id, body FROM app.posts",
  ],
  ["CREATE STATISTICS ON id, body FROM posts", "CREATE STATISTICS ON id, body FROM app.posts"],
  [
    "CREATE EXTENSION citext; CREATE TABLE ci (a citext, b citext[])",
    "CREATE EXTENSION citext SCHEMA app; CREATE TABLE app.ci (a app.citext, b app.citext[])",
  ],
  [
    "CREATE TRIGGER tr AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION app.touch()",
    "CREATE TRIGGER tr AFTER INSERT ON app.users FOR EACH ROW EXECUTE FUNCTION app.touch()",
  ],
  [
    "CREATE RULE log AS ON INSERT TO users DO ALSO INSERT INTO shared (id) SELECT new.id FROM posts",
    "CREATE RULE log AS ON INSERT TO app.users DO ALSO INSERT INTO public.shared (id) SELECT new.id FROM app.posts",
  ],
  [
    "CREATE POLICY p ON users USING (EXISTS (SELECT 1 FROM posts))",
    "CREATE POLICY p ON app.users USING (EXISTS (SELECT 1 FROM app.posts))",
  ],
  [
    "CREATE PUBLICATION pub FOR TABLE users, shared, TABLES IN SCHEMA CURRENT_SCHEMA",
    "CREATE PUBLICATION pub FOR TABLE app.users, public.shared, TABLES IN SCHEMA app",
  ],
  // Changes.
  [
    "ALTER TABLE users ADD COLUMN n integer DEFAULT nextval('counter'), ADD CONSTRAINT fk FOREIGN KEY (score) REFERENCES shared",
    "ALTER TABLE app.users ADD COLUMN n integer DEFAULT nextval('app.counter'), ADD CONSTRAINT fk FOREIGN KEY (score) REFERENCES public.shared",
  ],
  [
    "ALTER TABLE posts ALTER COLUMN author TYPE positive USING author::positive",
    "ALTER TABLE app.posts ALTER COLUMN author TYPE app.positive USING author::app.positive",
  ],
  [
    "ALTER TABLE parted ATTACH PARTITION part1 FOR VALUES IN (1)",
    "ALTER TABLE app.parted ATTACH PARTITION app.part1 FOR VALUES IN (1)",
  ],
  [
    "ALTER TABLE posts RENAME TO articles; ALTER TABLE articles SET SCHEMA public; ALTER TABLE articles DROP COLUMN body",
    "ALTER TABLE app.posts RENAME TO articles; ALTER TABLE app.articles SET SCHEMA public; ALTER TABLE public.articles DROP COLUMN body",
  ],
  ["ALTER INDEX posts_body RENAME TO other", "ALTER INDEX app.posts_body RENAME TO other"],
  ["ALTER INDEX users_pkey RENAME TO other", "ALTER INDEX app.users_pkey RENAME TO other"],
  [
    "ALTER SEQUENCE counter INCREMENT BY 5 OWNED BY users.id",
    "ALTER SEQUENCE app.counter INCREMENT BY 5 OWNED BY app.users.id",
  ],
  ["ALTER VIEW names RENAME TO labels", "ALTER VIEW app.names RENAME TO labels"],
  [
    "ALTER MATERIALIZED VIEW scores RENAME COLUMN score TO points",
    "ALTER MATERIALIZED VIEW app.scores RENAME COLUMN score TO points",
  ],
  [
    "ALTER TYPE mood RENAME VALUE 'ok' TO 'fine'; ALTER TYPE pair ADD ATTRIBUTE z mood",
    "ALTER TYPE app.mood RENAME VALUE 'ok' TO 'fine'; ALTER TYPE app.pair ADD ATTRIBUTE z app.mood",
  ],
  ["ALTER DOMAIN positive SET DEFAULT 1", "ALTER DOMAIN app.positive SET DEFAULT 1"],
  [
    "ALTER TRIGGER touched ON users RENAME TO other",
    "ALTER TRIGGER touched ON app.users RENAME TO other",
  ],
  ["ALTER RULE quiet ON part1 RENAME TO other", "ALTER RULE quiet ON app.part1 RENAME TO other"],
  ["ALTER POLICY own ON posts USING (id > 0)", "ALTER POLICY own ON app.posts USING (id > 0)"],
  // Drops.
  ["DROP TABLE posts, shared", "DROP TABLE app.posts, public.shared"],
  ["DROP TABLE IF EXISTS missing", "DROP TABLE IF EXISTS app.missing"],
  ["DROP INDEX posts_body", "DROP INDEX app.posts_body"],
  [
    "DROP VIEW names; DROP MATERIALIZED VIEW scores",
    "DROP VIEW app.names; DROP MATERIALIZED VIEW app.scores",
  ],
  ["DROP SEQUENCE counter", "DROP SEQUENCE app.counter"],
  [
    "DROP TYPE span, pair; DROP DOMAIN positive",
    "DROP TYPE app.span, app.pair; DROP DOMAIN app.positive",
  ],
  [
    "DROP TRIGGER touched ON users; DROP RULE quiet ON part1; DROP POLICY own ON posts",
    "DROP TRIGGER touched ON app.users; DROP RULE quiet ON app.part1; DROP POLICY own ON app.posts",
  ],
  // Other utility statements.
  [
    "COMMENT ON TABLE users IS 'a'; COMMENT ON COLUMN users.name IS 'b'; COMMENT ON TYPE mood IS 'c'; COMMENT ON INDEX posts_body IS 'd'; COMMENT ON TRIGGER touched ON users IS 'e'; COMMENT ON DOMAIN positive IS 'f'; COMMENT ON SEQUENCE counter IS 'g'",
    "COMMENT ON TABLE app.users IS 'a'; COMMENT ON COLUMN app.users.name IS 'b'; COMMENT ON TYPE app.mood IS 'c'; COMMENT ON INDEX app.posts_body IS 'd'; COMMENT ON TRIGGER touched ON app.users IS 'e'; COMMENT ON DOMAIN app.positive IS 'f'; COMMENT ON SEQUENCE app.counter IS 'g'",
  ],
  [
    "GRANT SELECT ON users, shared TO PUBLIC; GRANT USAGE ON SEQUENCE counter TO PUBLIC; GRANT USAGE ON TYPE mood TO PUBLIC; REVOKE USAGE ON DOMAIN positive FROM PUBLIC",
    "GRANT SELECT ON app.users, public.shared TO PUBLIC; GRANT USAGE ON SEQUENCE app.counter TO PUBLIC; GRANT USAGE ON TYPE app.mood TO PUBLIC; REVOKE USAGE ON DOMAIN app.positive FROM PUBLIC",
  ],
  [
    "BEGIN; LOCK TABLE users IN ACCESS EXCLUSIVE MODE; COMMIT",
    "BEGIN; LOCK TABLE app.users IN ACCESS EXCLUSIVE MODE; COMMIT",
  ],
  ["TRUNCATE users, shared CASCADE", "TRUNCATE app.users, public.shared CASCADE"],
  ["REFRESH MATERIALIZED VIEW scores", "REFRESH MATERIALIZED VIEW app.scores"],
  [
    "SELECT setval('counter', 5), currval('counter'::regclass)",
    "SELECT setval('app.counter', 5), currval('app.counter'::regclass)",
  ],
  // Data statements and queries.
  [
    "INSERT INTO posts (id, author) SELECT id, id FROM users WHERE mood = 'ok' ON CONFLICT (id) DO UPDATE SET body = excluded.body",
    "INSERT INTO app.posts (id, author) SELECT id, id FROM app.users WHERE mood = 'ok' ON CONFLICT (id) DO UPDATE SET body = excluded.body",
  ],
  [
    "UPDATE users SET score = s.id FROM shared s WHERE s.name = users.name",
    "UPDATE app.users SET score = s.id FROM public.shared s WHERE s.name = users.name",
  ],
  [
    "DELETE FROM posts USING users u WHERE u.id = posts.author",
    "DELETE FROM app.posts USING app.users u WHERE u.id = posts.author",
  ],
  [
    "MERGE INTO posts p USING users u ON u.id = p.author WHEN MATCHED THEN UPDATE SET body = u.name",
    "MERGE INTO app.posts p USING app.users u ON u.id = p.author WHEN MATCHED THEN UPDATE SET body = u.name",
  ],
  [
    "WITH users AS (SELECT * FROM users), gone AS (DELETE FROM posts RETURNING id) INSERT INTO shared (id) SELECT id FROM users",
    "WITH users AS (SELECT * FROM app.users), gone AS (DELETE FROM app.posts RETURNING id) INSERT INTO public.shared (id) SELECT id FROM users",
  ],
  [
    "SELECT users.name, app.users.id FROM users, LATERAL (SELECT * FROM posts WHERE author = users.id FOR UPDATE) x",
    "SELECT users.name, app.users.id FROM app.users, LATERAL (SELECT * FROM app.posts WHERE author = users.id FOR UPDATE) x",
  ],
  ["TABLE names", "TABLE app.names"],
  [
    "PREPARE pr AS SELECT * FROM users WHERE id = $1",
    "PREPARE pr AS SELECT * FROM app.users WHERE id = $1",
  ],
];
