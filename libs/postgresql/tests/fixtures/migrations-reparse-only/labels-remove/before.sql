CREATE TABLE t (a integer);
CREATE TABLE gone (a integer);
SECURITY LABEL FOR dummy ON TABLE t IS 'classified';
SECURITY LABEL FOR dummy ON COLUMN t.a IS 'secret';
SECURITY LABEL FOR dummy ON TABLE gone IS 'dropped with its table';
