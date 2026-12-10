// Shared setup for the SQLite probes: the objects most probes reference. Run on the engine only.

/** A plain table `t`, a second table `u` sharing column `a`, and an index on `t`. */
export const tables = `CREATE TABLE t(a INTEGER, b TEXT, c);
CREATE TABLE u(a INTEGER, d);
CREATE INDEX t_a ON t(a);`;

/** `tables` plus a view `w` over `t`. */
export const tablesAndView = `${tables}
CREATE VIEW w AS SELECT a, b FROM t;`;

/** `tables` plus an attached in-memory database `aux` holding a table `x`. */
export const attached = `${tables}
ATTACH ':memory:' AS aux;
CREATE TABLE aux.x(a);`;

/** A parent table with a primary key, for foreign keys. */
export const parent = "CREATE TABLE p(id INTEGER PRIMARY KEY, k UNIQUE);";
