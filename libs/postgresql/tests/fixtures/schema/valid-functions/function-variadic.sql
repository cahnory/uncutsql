-- VARIADIC parameters: the last input parameter, an array.
CREATE SCHEMA app;
CREATE FUNCTION app.sum_all(VARIADIC nums integer[]) RETURNS integer LANGUAGE sql
  AS $$SELECT sum(n)::integer FROM unnest(nums) AS n$$;
CREATE FUNCTION app.label_all(prefix text, VARIADIC parts text[]) RETURNS text LANGUAGE sql
  RETURN prefix || array_to_string(parts, ',');
CREATE TABLE app.sums (id integer PRIMARY KEY, total integer);
