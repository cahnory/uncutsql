-- CONCURRENTLY cannot run in the implicit transaction of a multi-statement query, so this
-- fixture is one statement on a table every database has.
CREATE INDEX CONCURRENTLY i ON information_schema.sql_features (feature_id);
