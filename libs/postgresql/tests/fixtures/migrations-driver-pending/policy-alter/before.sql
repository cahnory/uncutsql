CREATE TABLE docs (id integer, owner_name text, body text);
ALTER TABLE docs ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_use ON docs USING (id > 0);
CREATE POLICY p_check ON docs FOR UPDATE USING (id > 0) WITH CHECK (id > 0);
CREATE POLICY p_roles ON docs FOR SELECT TO CURRENT_USER USING (id > 0);
CREATE POLICY p_gone ON docs USING (id > 1);
