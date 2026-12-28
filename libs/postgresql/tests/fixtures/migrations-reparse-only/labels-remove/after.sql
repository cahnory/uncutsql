CREATE TABLE t (a integer);
SECURITY LABEL FOR dummy ON COLUMN t.a IS 'secret';
