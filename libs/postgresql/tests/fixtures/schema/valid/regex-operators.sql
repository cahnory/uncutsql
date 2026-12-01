-- Regular expression operators and JSON @>, ?, #> in CHECK, defaults, indexes and views.
CREATE TABLE docs (
  id bigint GENERATED ALWAYS AS IDENTITY,
  code text NOT NULL,
  payload jsonb NOT NULL,
  flag boolean DEFAULT ('a' ~ 'a'),
  CONSTRAINT docs_code CHECK (code ~ '^[a-z]+$' AND code !~* 'x{3}'),
  CONSTRAINT docs_code_ci CHECK (code ~* '^a' OR code !~ 'b'),
  CONSTRAINT docs_payload CHECK (payload @> '{"k": 1}' OR payload ? 'k' OR payload #> '{a,b}' IS NOT NULL)
);
CREATE INDEX docs_lower ON docs ((code ~ 'a'));
CREATE INDEX docs_has_key ON docs ((payload ? 'k'));
CREATE VIEW matching AS SELECT id FROM docs WHERE code ~* 'a' AND payload @> '{"k": 1}' AND payload ? 'k';
