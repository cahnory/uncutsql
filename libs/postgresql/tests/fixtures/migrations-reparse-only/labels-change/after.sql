CREATE TABLE t (a integer);
SECURITY LABEL FOR dummy ON TABLE t IS 'unclassified';
SECURITY LABEL FOR other ON TABLE t IS 'kept';
