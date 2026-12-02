CREATE TABLE doc (id uuid PRIMARY KEY, code text, body jsonb);
CREATE INDEX doc_id ON doc (id uuid_ops);
CREATE INDEX doc_code ON doc (code text_pattern_ops);
CREATE INDEX doc_body ON doc USING gin (body);
