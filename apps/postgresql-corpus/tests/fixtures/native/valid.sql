-- Self-written fixture: valid PostgreSQL with roles that do not exist yet and a meta-command.
\restrict fixture

CREATE TABLE public.authors (
  id integer PRIMARY KEY,
  name text NOT NULL
);

ALTER TABLE public.authors OWNER TO corpus_fixture_owner;

REVOKE ALL ON TABLE public.authors FROM PUBLIC;
GRANT SELECT ON TABLE public.authors TO corpus_fixture_reader, "Corpus Fixture Auditor";

\unrestrict fixture
