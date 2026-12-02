-- PostgreSQL: function app.f() does not exist.
CREATE SCHEMA app;
CREATE TABLE t (a integer DEFAULT app.f());
