CREATE TABLE docs (id integer, owner_name text);
CREATE FUNCTION visible(n bigint) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT n > 0 $$;
ALTER TABLE docs ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_cmd ON docs FOR DELETE USING (id > 0);
CREATE POLICY p_kind ON docs AS RESTRICTIVE USING (id > 0);
CREATE POLICY p_drop_check ON docs USING (id > 0);
CREATE POLICY p_fn ON docs USING (visible(id));
CREATE POLICY p_col ON docs USING (owner_name IS NOT NULL);
