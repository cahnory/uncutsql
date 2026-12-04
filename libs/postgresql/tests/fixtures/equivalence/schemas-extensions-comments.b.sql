CREATE SCHEMA app;
CREATE EXTENSION citext VERSION '1.8';
CREATE TABLE app.t (a integer, name citext);
COMMENT ON TABLE app.t IS 'second';
