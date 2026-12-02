CREATE TABLE doc (id integer PRIMARY KEY, code text, body jsonb, at timestamp);
CREATE INDEX doc_code ON doc (code);
CREATE INDEX doc_code_hash ON doc USING spgist (code);
CREATE INDEX doc_body ON doc USING gin (body);
CREATE INDEX doc_at ON doc USING brin (at);
