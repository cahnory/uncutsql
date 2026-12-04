CREATE TYPE feeling AS ENUM ('a', 'c');
CREATE TABLE t (m feeling DEFAULT 'a', n feeling CHECK (n <> 'c'));
ALTER TYPE public.feeling RENAME TO mood;
ALTER TYPE public.mood RENAME VALUE 'c' TO 'b';
CREATE TYPE mood_new AS ENUM ('b');
ALTER TABLE t ALTER COLUMN n TYPE mood_new USING n::text::mood_new;
ALTER TABLE t ALTER COLUMN m DROP DEFAULT;
ALTER TABLE t ALTER COLUMN m TYPE mood_new USING m::text::mood_new;
DROP TYPE public.mood;
