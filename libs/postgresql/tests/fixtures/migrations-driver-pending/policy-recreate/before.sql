CREATE TABLE docs (id integer, owner_name text, body text);
CREATE FUNCTION visible(n integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT n > 0 $$;
ALTER TABLE docs ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_cmd ON docs FOR SELECT USING (id > 0);
CREATE POLICY p_kind ON docs USING (id > 0);
CREATE POLICY p_drop_check ON docs USING (id > 0) WITH CHECK (id > 1);
CREATE POLICY p_fn ON docs USING (visible(id));
CREATE POLICY p_col ON docs USING (body IS NOT NULL);
