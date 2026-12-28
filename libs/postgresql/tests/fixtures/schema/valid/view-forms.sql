-- CREATE VIEW options: check options, WITH (…), OR REPLACE, RECURSIVE and TEMP (ADR 0061 Decision 3).
CREATE TABLE t (a integer);
CREATE VIEW v_cascaded AS SELECT a FROM t WHERE a > 0 WITH CHECK OPTION;
CREATE VIEW v_local AS SELECT a FROM t WHERE a > 0 WITH LOCAL CHECK OPTION;
CREATE VIEW v_options WITH (security_barrier, security_invoker = true, check_option = local) AS SELECT a FROM t;
CREATE OR REPLACE VIEW v_options WITH (security_barrier) AS SELECT a, a + 1 AS b FROM t;
CREATE RECURSIVE VIEW v_recursive (n) AS SELECT 1 UNION ALL SELECT n + 1 FROM v_recursive WHERE n < 3;
CREATE TEMP VIEW v_temp AS SELECT 1 AS a;
