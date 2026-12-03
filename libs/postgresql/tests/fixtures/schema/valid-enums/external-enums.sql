DECLARE EXTERNAL TYPE auth.level AS ENUM ('aal1', 'aal2');
DECLARE EXTERNAL TYPE auth."Factor Type" AS ENUM ();
DECLARE EXTERNAL TABLE auth.sessions (id integer PRIMARY KEY, level auth.level);
DECLARE EXTERNAL FUNCTION auth.current_level() RETURNS auth.level STABLE;

CREATE TYPE mood AS ENUM ('ok');

CREATE TABLE grants (
  session integer REFERENCES auth.sessions (id),
  level auth.level NOT NULL DEFAULT 'aal1'::auth.level,
  factors auth."Factor Type"[],
  mood public.mood
);

CREATE FUNCTION level_of(wanted auth.level) RETURNS auth.level LANGUAGE sql AS 'SELECT wanted';
