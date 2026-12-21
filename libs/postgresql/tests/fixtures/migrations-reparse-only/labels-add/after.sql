CREATE TABLE t (a integer);
COMMENT ON TABLE t IS 'a table';
SECURITY LABEL FOR dummy ON TABLE t IS 'classified';
SECURITY LABEL FOR dummy ON COLUMN t.a IS 'secret';
SECURITY LABEL ON SCHEMA public IS 'open';
