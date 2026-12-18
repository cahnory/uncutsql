CREATE TABLE docs (id integer, owner_name text, body text);
CREATE TABLE members (name text);
ALTER TABLE docs ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_all ON docs USING (owner_name = current_user);
CREATE POLICY p_read ON docs AS RESTRICTIVE FOR SELECT USING (EXISTS (SELECT 1 FROM members WHERE members.name = docs.owner_name));
CREATE POLICY p_write ON docs FOR INSERT WITH CHECK (id > 0);
