CREATE TABLE doc (id uuid PRIMARY KEY, code text, body jsonb);
CREATE INDEX doc_id ON doc (id);
CREATE INDEX doc_code ON doc (code);
CREATE INDEX doc_body ON doc USING gin (body jsonb_path_ops);
