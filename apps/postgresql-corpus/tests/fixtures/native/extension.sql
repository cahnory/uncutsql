-- Self-written fixture: an extension that no server provides, and one that ships with PostgreSQL.
CREATE EXTENSION IF NOT EXISTS plpgsql;
CREATE EXTENSION "uncutsql_missing_extension" WITH SCHEMA public;
