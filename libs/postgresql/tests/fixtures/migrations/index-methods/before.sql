CREATE TABLE doc (id integer PRIMARY KEY, code text, body jsonb, at timestamp);
CREATE INDEX doc_code ON doc USING btree (code);
CREATE INDEX doc_code_hash ON doc USING hash (code);
CREATE INDEX doc_body ON doc USING gin (body);
CREATE INDEX doc_at ON doc (at);
