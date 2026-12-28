// Top-level statements other than CREATE TABLE: queries, DML, schema objects, transactions and
// database maintenance.
import type { Section } from "../../src/catalog.ts";
import { attached, tables, tablesAndView } from "./setup.ts";

const doc = (page: string) => `https://sqlite.org/${page}.html`;

export const queryStatements: Section = {
  items: [
    {
      form: "SELECT statement",
      probes: ["SELECT 1;", "SELECT a, b FROM t WHERE a > 0 ORDER BY b LIMIT 2;"],
      reference: doc("lang_select"),
      setup: tables,
    },
    {
      form: "VALUES statement",
      probes: ["VALUES (1, 2);", "VALUES (1), (2);"],
      reference: `${doc("lang_select")}#values`,
    },
    {
      form: "Compound SELECT statement",
      probes: ["SELECT a FROM t UNION SELECT a FROM u;"],
      reference: `${doc("lang_select")}#compound`,
      setup: tables,
    },
    {
      form: "WITH … SELECT statement",
      probes: [
        "WITH c AS (SELECT a FROM t) SELECT a FROM c;",
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT i FROM n;",
      ],
      reference: doc("lang_with"),
      setup: tables,
    },
    {
      form: "EXPLAIN",
      probes: ["EXPLAIN SELECT 1;", "EXPLAIN DELETE FROM t;"],
      reference: doc("lang_explain"),
      rejects: [
        "EXPLAIN EXPLAIN SELECT 1;",
        "EXPLAIN QUERY PLAN EXPLAIN SELECT 1;",
        "EXPLAIN QUERY SELECT 1;",
      ],
      setup: tables,
    },
    {
      form: "EXPLAIN QUERY PLAN",
      probes: [
        "EXPLAIN QUERY PLAN SELECT a FROM t WHERE a = 1;",
        "EXPLAIN QUERY PLAN UPDATE t SET b = 'x';",
      ],
      reference: doc("eqp"),
      setup: tables,
    },
  ],
  title: "Query statements",
};

const insert = doc("lang_insert");
const upsert = doc("lang_upsert");
const update = doc("lang_update");
const remove = doc("lang_delete");
const returning = doc("lang_returning");

export const insertStatements: Section = {
  items: [
    {
      form: "INSERT INTO … VALUES",
      probes: [
        "INSERT INTO t VALUES (1, 'x', NULL);",
        "INSERT INTO t VALUES (1, 'x', NULL), (2, 'y', 3);",
      ],
      reference: insert,
      setup: tables,
    },
    {
      form: "INSERT with a column list",
      probes: ["INSERT INTO t(a) VALUES (1);", "INSERT INTO t(a, b) VALUES (1, 'x');"],
      reference: insert,
      setup: tables,
    },
    {
      form: "INSERT into schema.table",
      oneDocument: true,
      probes: ["INSERT INTO main.t(a) VALUES (2);", "INSERT INTO aux.x VALUES (2);"],
      reference: insert,
      setup: attached,
    },
    {
      form: "INSERT with a table alias (AS alias)",
      probes: ["INSERT INTO t AS n(a) VALUES (3);"],
      reference: insert,
      setup: tables,
    },
    {
      form: "INSERT … SELECT",
      probes: [
        "INSERT INTO t(a) SELECT a FROM u;",
        "INSERT INTO t(a) SELECT a FROM u UNION SELECT 1;",
      ],
      reference: insert,
      setup: tables,
    },
    {
      form: "INSERT … DEFAULT VALUES",
      probes: ["INSERT INTO t DEFAULT VALUES;"],
      reference: insert,
      rejects: ["INSERT INTO t DEFAULT VALUES ON CONFLICT DO NOTHING;"],
      setup: tables,
    },
    {
      form: "INSERT OR ROLLBACK / ABORT / FAIL / IGNORE / REPLACE",
      probes: [
        "INSERT OR ROLLBACK INTO t(a) VALUES (1);",
        "INSERT OR ABORT INTO t(a) VALUES (1);",
        "INSERT OR FAIL INTO t(a) VALUES (1);",
        "INSERT OR IGNORE INTO t(a) VALUES (1);",
        "INSERT OR REPLACE INTO t(a) VALUES (1);",
      ],
      reference: insert,
      rejects: [
        "INSERT OR REPLACE OR IGNORE INTO t(a) VALUES (1);",
        "REPLACE OR IGNORE INTO t(a) VALUES (1);",
      ],
      setup: tables,
    },
    {
      form: "REPLACE INTO",
      probes: ["REPLACE INTO t(a) VALUES (1);", "REPLACE INTO t DEFAULT VALUES;"],
      reference: doc("lang_replace"),
      setup: tables,
    },
    {
      form: "WITH … INSERT",
      probes: [
        "WITH c AS (SELECT 1 AS x) INSERT INTO t(a) SELECT x FROM c;",
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3) INSERT INTO t(a) SELECT x FROM c;",
      ],
      reference: insert,
      setup: tables,
    },
    {
      form: "Upsert ON CONFLICT DO NOTHING",
      probes: [
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT DO NOTHING;",
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO NOTHING;",
      ],
      reference: upsert,
      setup: "CREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER, m TEXT UNIQUE);",
    },
    {
      form: "Upsert ON CONFLICT (target) DO UPDATE SET",
      probes: [
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO UPDATE SET n = excluded.n;",
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO UPDATE SET n = n + 1, m = excluded.m;",
      ],
      reference: upsert,
      setup: "CREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER, m TEXT UNIQUE);",
    },
    {
      form: "Upsert DO UPDATE without a conflict target",
      probes: ["INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT DO UPDATE SET n = 2;"],
      reference: upsert,
      setup: "CREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER, m TEXT UNIQUE);",
    },
    {
      form: "Upsert conflict target with COLLATE / order / WHERE",
      probes: [
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (m COLLATE NOCASE) WHERE n > 0 DO NOTHING;",
      ],
      reference: upsert,
      setup: `CREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER, m TEXT);
CREATE UNIQUE INDEX k_m ON k(m COLLATE NOCASE) WHERE n > 0;`,
    },
    {
      form: "Upsert DO UPDATE … WHERE",
      probes: [
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO UPDATE SET n = excluded.n WHERE n < excluded.n;",
      ],
      reference: upsert,
      setup: "CREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER, m TEXT UNIQUE);",
    },
    {
      form: "Upsert DO UPDATE SET (column list) = row value",
      probes: [
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO UPDATE SET (n, m) = (excluded.n, excluded.m);",
      ],
      reference: upsert,
      setup: "CREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER, m TEXT UNIQUE);",
    },
    {
      form: "Several upsert clauses",
      probes: [
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO NOTHING ON CONFLICT (m) DO UPDATE SET n = 0 ON CONFLICT DO NOTHING;",
      ],
      reference: upsert,
      rejects: [
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT DO NOTHING ON CONFLICT (id) DO NOTHING;",
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT DO UPDATE SET n = 1 ON CONFLICT (id) DO NOTHING;",
      ],
      setup: "CREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER, m TEXT UNIQUE);",
    },
    {
      form: "Upsert after INSERT … SELECT … WHERE",
      probes: ["INSERT INTO k SELECT 1, 1, 'a' WHERE true ON CONFLICT (id) DO NOTHING;"],
      reference: `${upsert}#parseambig`,
      setup: "CREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER, m TEXT UNIQUE);",
    },
    {
      form: "INSERT … RETURNING",
      probes: [
        "INSERT INTO t(a) VALUES (1) RETURNING *;",
        "INSERT INTO t(a) VALUES (1) RETURNING a, b;",
        "INSERT INTO t(a) VALUES (1) RETURNING a + 1 AS next, b label;",
      ],
      reference: returning,
      rejects: ["INSERT INTO t(a) VALUES (1) RETURNING a ON CONFLICT DO NOTHING;"],
      setup: tables,
    },
    {
      form: "Upsert … RETURNING",
      probes: [
        "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO UPDATE SET n = 2 RETURNING id, n;",
      ],
      reference: returning,
      setup: "CREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER, m TEXT UNIQUE);",
    },
  ],
  title: "INSERT and REPLACE",
};

export const updateDelete: Section = {
  items: [
    {
      form: "UPDATE … SET",
      probes: ["UPDATE t SET a = 1;", "UPDATE t SET a = 1, b = 'x' WHERE c IS NULL;"],
      reference: update,
      setup: tables,
    },
    {
      form: "UPDATE SET (column list) = row value",
      probes: [
        "UPDATE t SET (a, b) = (1, 'x');",
        "UPDATE t SET (a, b) = (SELECT a, d FROM u), c = 0;",
      ],
      reference: update,
      setup: tables,
    },
    {
      form: "UPDATE OR ROLLBACK / ABORT / REPLACE / FAIL / IGNORE",
      probes: [
        "UPDATE OR ROLLBACK t SET a = 1;",
        "UPDATE OR ABORT t SET a = 1;",
        "UPDATE OR REPLACE t SET a = 1;",
        "UPDATE OR FAIL t SET a = 1;",
        "UPDATE OR IGNORE t SET a = 1;",
      ],
      reference: update,
      rejects: ["UPDATE OR REPLACE OR IGNORE t SET a = 1;", "UPDATE OR t SET a = 1;"],
      setup: tables,
    },
    {
      form: "UPDATE schema.table",
      oneDocument: true,
      probes: ["UPDATE main.t SET a = 2;", "UPDATE aux.x SET a = 2;"],
      reference: update,
      setup: attached,
    },
    {
      form: "UPDATE with a table alias",
      probes: ["UPDATE t AS x SET a = x.a + 1;"],
      reference: "https://sqlite.org/syntax/qualified-table-name.html",
      setup: tables,
    },
    {
      form: "UPDATE … INDEXED BY / NOT INDEXED",
      probes: [
        "UPDATE t INDEXED BY t_a SET b = 'x' WHERE a = 1;",
        "UPDATE t NOT INDEXED SET b = 'x' WHERE a = 1;",
      ],
      reference: "https://sqlite.org/lang_indexedby.html",
      setup: tables,
    },
    {
      form: "UPDATE … FROM",
      probes: [
        "UPDATE t SET b = u.d FROM u WHERE u.a = t.a;",
        "UPDATE t SET b = s.d FROM (SELECT a, d FROM u) AS s JOIN u AS z USING (a) WHERE s.a = t.a;",
      ],
      reference: `${update}#upfrom`,
      setup: tables,
    },
    {
      form: "UPDATE … RETURNING",
      probes: ["UPDATE t SET a = 1 RETURNING *;", "UPDATE t SET a = 1 RETURNING a AS x, b;"],
      reference: returning,
      rejects: [
        "UPDATE t SET a = 1 RETURNING * WHERE a = 1;",
        "UPDATE t SET a = 1 WHERE a = 1 FROM u;",
      ],
      setup: tables,
    },
    {
      form: "WITH … UPDATE",
      probes: ["WITH c AS (SELECT 1 AS x) UPDATE t SET a = (SELECT x FROM c);"],
      reference: update,
      setup: tables,
    },
    {
      form: "DELETE FROM",
      probes: ["DELETE FROM t;", "DELETE FROM t WHERE a > 1;"],
      reference: remove,
      // The default build has no SQLITE_ENABLE_UPDATE_DELETE_LIMIT.
      rejects: ["DELETE FROM t LIMIT 1;", "DELETE OR IGNORE FROM t;"],
      setup: tables,
    },
    {
      form: "DELETE FROM schema.table",
      oneDocument: true,
      probes: ["DELETE FROM main.t WHERE a = 2;", "DELETE FROM aux.x;"],
      reference: remove,
      setup: attached,
    },
    {
      form: "DELETE with a table alias",
      probes: ["DELETE FROM t AS x WHERE x.a = 1;"],
      reference: "https://sqlite.org/syntax/qualified-table-name.html",
      setup: tables,
    },
    {
      form: "DELETE … INDEXED BY / NOT INDEXED",
      probes: [
        "DELETE FROM t INDEXED BY t_a WHERE a = 1;",
        "DELETE FROM t NOT INDEXED WHERE a = 1;",
      ],
      reference: "https://sqlite.org/lang_indexedby.html",
      rejects: [
        "DELETE FROM t INDEXED BY t_a NOT INDEXED;",
        "DELETE FROM t WHERE a = 1 INDEXED BY t_a;",
      ],
      setup: tables,
    },
    {
      form: "DELETE … RETURNING",
      probes: ["DELETE FROM t RETURNING *;", "DELETE FROM t WHERE a = 1 RETURNING a, b AS label;"],
      reference: returning,
      rejects: ["DELETE FROM t RETURNING * WHERE a = 1;"],
      setup: tables,
    },
    {
      form: "WITH … DELETE",
      probes: ["WITH c AS (SELECT 1 AS x) DELETE FROM t WHERE a IN c;"],
      reference: remove,
      setup: tables,
    },
  ],
  title: "UPDATE and DELETE",
};

export const schemaStatements: Section = {
  items: [
    {
      form: "CREATE INDEX",
      probes: ["CREATE INDEX t_b ON t(b);", "CREATE INDEX t_bc ON t(b, c);"],
      reference: doc("lang_createindex"),
      setup: tables,
    },
    {
      form: "CREATE UNIQUE INDEX",
      probes: ["CREATE UNIQUE INDEX t_ub ON t(b);"],
      reference: doc("lang_createindex"),
      setup: tables,
    },
    {
      form: "CREATE INDEX IF NOT EXISTS",
      probes: [
        "CREATE INDEX IF NOT EXISTS t_a ON t(a);",
        "CREATE UNIQUE INDEX IF NOT EXISTS t_uc ON t(c);",
      ],
      reference: doc("lang_createindex"),
      setup: tables,
    },
    {
      form: "CREATE INDEX schema.index",
      oneDocument: true,
      probes: ["CREATE INDEX main.t_c ON t(c);", "CREATE INDEX aux.x_a ON x(a);"],
      reference: doc("lang_createindex"),
      setup: attached,
    },
    {
      form: "Indexed column with COLLATE / ASC / DESC",
      probes: [
        "CREATE INDEX t_bn ON t(b COLLATE NOCASE);",
        "CREATE INDEX t_ad ON t(a DESC, b ASC);",
        "CREATE INDEX t_bnd ON t(b COLLATE NOCASE DESC);",
      ],
      reference: "https://sqlite.org/syntax/indexed-column.html",
      setup: tables,
    },
    {
      form: "Index on expressions",
      probes: ["CREATE INDEX t_expr ON t(a + 1);", "CREATE INDEX t_lower ON t(lower(b), a);"],
      reference: "https://sqlite.org/expridx.html",
      setup: tables,
    },
    {
      form: "Partial index (WHERE)",
      probes: ["CREATE INDEX t_part ON t(a) WHERE b IS NOT NULL;"],
      reference: "https://sqlite.org/partialindex.html",
      setup: tables,
    },
    {
      form: "CREATE VIEW",
      probes: ["CREATE VIEW plain_view AS SELECT a FROM t;"],
      reference: doc("lang_createview"),
      setup: tables,
    },
    {
      form: "CREATE TEMP / TEMPORARY VIEW",
      probes: [
        "CREATE TEMP VIEW tv1 AS SELECT a FROM t;",
        "CREATE TEMPORARY VIEW tv2 AS SELECT a FROM t;",
      ],
      reference: doc("lang_createview"),
      setup: tables,
    },
    {
      form: "CREATE VIEW IF NOT EXISTS",
      probes: ["CREATE VIEW IF NOT EXISTS w AS SELECT a FROM t;"],
      reference: doc("lang_createview"),
      setup: tablesAndView,
    },
    {
      form: "CREATE VIEW schema.view",
      oneDocument: true,
      probes: ["CREATE VIEW main.mv AS SELECT a FROM t;", "CREATE VIEW aux.av AS SELECT a FROM x;"],
      reference: doc("lang_createview"),
      setup: attached,
    },
    {
      form: "CREATE VIEW with a column list",
      probes: ["CREATE VIEW cv(x, y) AS SELECT a, b FROM t;"],
      reference: doc("lang_createview"),
      setup: tables,
    },
    {
      form: "CREATE TRIGGER",
      probes: ["CREATE TRIGGER tr_plain INSERT ON t BEGIN DELETE FROM u; END;"],
      reference: doc("lang_createtrigger"),
      setup: tables,
    },
    {
      form: "CREATE TEMP / TEMPORARY TRIGGER",
      probes: [
        "CREATE TEMP TRIGGER tr_t1 AFTER INSERT ON t BEGIN DELETE FROM u; END;",
        "CREATE TEMPORARY TRIGGER tr_t2 AFTER INSERT ON t BEGIN DELETE FROM u; END;",
      ],
      reference: `${doc("lang_createtrigger")}#temptrig`,
      setup: tables,
    },
    {
      form: "CREATE TRIGGER IF NOT EXISTS",
      probes: ["CREATE TRIGGER IF NOT EXISTS tr_ine AFTER INSERT ON t BEGIN DELETE FROM u; END;"],
      reference: doc("lang_createtrigger"),
      setup: tables,
    },
    {
      form: "CREATE TRIGGER schema.trigger",
      probes: ["CREATE TRIGGER main.tr_s AFTER INSERT ON t BEGIN DELETE FROM u; END;"],
      reference: doc("lang_createtrigger"),
      setup: tables,
    },
    {
      form: "Trigger timing BEFORE / AFTER",
      probes: [
        "CREATE TRIGGER tr_b BEFORE DELETE ON t BEGIN DELETE FROM u; END;",
        "CREATE TRIGGER tr_a AFTER DELETE ON t BEGIN DELETE FROM u; END;",
      ],
      reference: doc("lang_createtrigger"),
      setup: tables,
    },
    {
      form: "Trigger timing INSTEAD OF",
      probes: [
        "CREATE TRIGGER tr_io INSTEAD OF INSERT ON w BEGIN INSERT INTO t(a, b) VALUES (new.a, new.b); END;",
      ],
      reference: `${doc("lang_createtrigger")}#instead_of_trigger`,
      setup: tablesAndView,
    },
    {
      form: "Trigger event DELETE / INSERT / UPDATE",
      probes: [
        "CREATE TRIGGER tr_d AFTER DELETE ON t BEGIN DELETE FROM u WHERE a = old.a; END;",
        "CREATE TRIGGER tr_i AFTER INSERT ON t BEGIN DELETE FROM u WHERE a = new.a; END;",
        "CREATE TRIGGER tr_u AFTER UPDATE ON t BEGIN DELETE FROM u WHERE a = old.a OR a = new.a; END;",
      ],
      reference: doc("lang_createtrigger"),
      setup: tables,
    },
    {
      form: "Trigger event UPDATE OF columns",
      probes: [
        "CREATE TRIGGER tr_uo AFTER UPDATE OF a ON t BEGIN DELETE FROM u; END;",
        "CREATE TRIGGER tr_uo2 AFTER UPDATE OF a, b ON t BEGIN DELETE FROM u; END;",
      ],
      reference: doc("lang_createtrigger"),
      setup: tables,
    },
    {
      form: "FOR EACH ROW",
      probes: ["CREATE TRIGGER tr_fer AFTER INSERT ON t FOR EACH ROW BEGIN DELETE FROM u; END;"],
      reference: doc("lang_createtrigger"),
      rejects: ["CREATE TRIGGER r AFTER INSERT ON t FOR EACH STATEMENT BEGIN DELETE FROM u; END;"],
      setup: tables,
    },
    {
      form: "Trigger WHEN condition",
      probes: [
        "CREATE TRIGGER tr_w AFTER INSERT ON t WHEN new.a > 0 BEGIN DELETE FROM u; END;",
        "CREATE TRIGGER tr_w2 AFTER INSERT ON t FOR EACH ROW WHEN new.a > 0 BEGIN DELETE FROM u; END;",
      ],
      reference: doc("lang_createtrigger"),
      setup: tables,
    },
    {
      form: "Trigger body: UPDATE",
      probes: [
        "CREATE TRIGGER tr_bu AFTER INSERT ON t BEGIN UPDATE u SET d = new.b WHERE a = new.a; END;",
        "CREATE TRIGGER tr_bu2 AFTER INSERT ON t BEGIN UPDATE OR IGNORE u SET d = 1; END;",
      ],
      reference: doc("lang_createtrigger"),
      rejects: [
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN WITH c AS (SELECT 1) UPDATE u SET d = 1; END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN UPDATE main.u SET d = 1; END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN UPDATE u INDEXED BY u_a SET d = 1; END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN UPDATE u SET d = 1 RETURNING d; END;",
      ],
      setup: tables,
    },
    {
      form: "Trigger body: INSERT",
      probes: [
        "CREATE TRIGGER tr_bi AFTER INSERT ON t BEGIN INSERT INTO u(a) VALUES (new.a); END;",
        "CREATE TRIGGER tr_bi2 AFTER INSERT ON t BEGIN INSERT OR REPLACE INTO u SELECT a, b FROM t; END;",
        "CREATE TRIGGER tr_bi3 AFTER INSERT ON t BEGIN REPLACE INTO u(a) VALUES (new.a); END;",
      ],
      reference: doc("lang_createtrigger"),
      rejects: [
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN INSERT INTO main.u(a) VALUES (1); END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN INSERT INTO u DEFAULT VALUES; END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN INSERT INTO u(a) VALUES (1) RETURNING a; END;",
      ],
      setup: tables,
    },
    {
      form: "Trigger body: upsert",
      probes: [
        "CREATE TRIGGER tr_bup AFTER INSERT ON t BEGIN INSERT INTO k VALUES (new.a, 1) ON CONFLICT (id) DO UPDATE SET n = n + 1; END;",
      ],
      reference: doc("lang_createtrigger"),
      setup: `${tables}\nCREATE TABLE k(id INTEGER PRIMARY KEY, n INTEGER);`,
    },
    {
      form: "Trigger body: DELETE",
      probes: ["CREATE TRIGGER tr_bd AFTER INSERT ON t BEGIN DELETE FROM u WHERE a = new.a; END;"],
      reference: doc("lang_createtrigger"),
      rejects: [
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN WITH c AS (SELECT 1) DELETE FROM u; END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN DELETE FROM main.u; END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN DELETE FROM u NOT INDEXED; END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN DELETE FROM u RETURNING *; END;",
      ],
      setup: tables,
    },
    {
      form: "Trigger body: SELECT",
      probes: [
        "CREATE TRIGGER tr_bs AFTER INSERT ON t BEGIN SELECT a FROM u WHERE a = new.a; END;",
      ],
      reference: doc("lang_createtrigger"),
      setup: tables,
    },
    {
      form: "Trigger body with several statements",
      probes: [
        "CREATE TRIGGER tr_many AFTER INSERT ON t BEGIN DELETE FROM u; INSERT INTO u(a) VALUES (new.a); UPDATE u SET d = 0; SELECT 1; END;",
      ],
      reference: doc("lang_createtrigger"),
      rejects: [
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN SELECT 1 END;",
        "CREATE TRIGGER r AFTER INSERT ON t BEGIN EXPLAIN SELECT 1; END;",
      ],
      setup: tables,
    },
    {
      form: "DROP INDEX",
      probes: ["DROP INDEX t_a;", "DROP INDEX IF EXISTS no_such_index;", "DROP INDEX main.t_a;"],
      reference: doc("lang_dropindex"),
      setup: tables,
    },
    {
      form: "DROP VIEW",
      probes: ["DROP VIEW w;", "DROP VIEW IF EXISTS no_such_view;", "DROP VIEW main.w;"],
      reference: doc("lang_dropview"),
      setup: tablesAndView,
    },
    {
      form: "DROP TRIGGER",
      probes: [
        "DROP TRIGGER tr;",
        "DROP TRIGGER IF EXISTS no_such_trigger;",
        "DROP TRIGGER main.tr;",
      ],
      reference: doc("lang_droptrigger"),
      setup: `${tables}\nCREATE TRIGGER tr AFTER INSERT ON t BEGIN DELETE FROM u; END;`,
    },
    {
      form: "DROP TABLE",
      probes: ["DROP TABLE u;", "DROP TABLE IF EXISTS no_such_table;", "DROP TABLE main.u;"],
      reference: doc("lang_droptable"),
      setup: tables,
    },
  ],
  title: "Indexes, views and triggers",
};

export const alterTable: Section = {
  items: [
    {
      form: "ALTER TABLE … RENAME TO",
      oneDocument: true,
      probes: ["ALTER TABLE t RENAME TO t2;", "ALTER TABLE aux.x RENAME TO x2;"],
      reference: `${doc("lang_altertable")}#altertabrename`,
      setup: attached,
    },
    {
      form: "ALTER TABLE … RENAME [COLUMN] … TO",
      probes: ["ALTER TABLE t RENAME COLUMN b TO b2;", "ALTER TABLE t RENAME c TO c2;"],
      reference: `${doc("lang_altertable")}#altertabmvcol`,
      setup: tables,
    },
    {
      form: "ALTER TABLE … ADD [COLUMN]",
      probes: [
        "ALTER TABLE t ADD COLUMN e TEXT;",
        "ALTER TABLE t ADD f;",
        "ALTER TABLE t ADD COLUMN g INTEGER NOT NULL DEFAULT 0 CHECK (g >= 0);",
        "ALTER TABLE main.t ADD COLUMN h;",
      ],
      reference: `${doc("lang_altertable")}#altertabaddcol`,
      rejects: [
        "ALTER TABLE t ADD COLUMN e, ADD COLUMN f;",
        "ALTER TABLE t ADD UNIQUE (a);",
        "ALTER TABLE t ADD COLUMN where;",
      ],
      setup: tables,
    },
    {
      form: "ALTER TABLE … DROP [COLUMN]",
      probes: ["ALTER TABLE t DROP COLUMN c;", "ALTER TABLE t DROP b;"],
      reference: `${doc("lang_altertable")}#altertabdropcol`,
      setup: tables,
    },
    {
      form: "ALTER TABLE … ADD [CONSTRAINT name] CHECK (…)",
      probes: [
        "ALTER TABLE t ADD CHECK (a > 0);",
        "ALTER TABLE t ADD CONSTRAINT a_positive CHECK (a > 0);",
        "ALTER TABLE t ADD CONSTRAINT a_small CHECK (a < 10) ON CONFLICT ABORT;",
      ],
      reference: doc("lang_altertable"),
      setup: tables,
    },
    {
      form: "ALTER TABLE … DROP CONSTRAINT",
      probes: ["ALTER TABLE t DROP CONSTRAINT a_positive;"],
      reference: doc("lang_altertable"),
      setup: "CREATE TABLE t(a, CONSTRAINT a_positive CHECK (a > 0));",
    },
    {
      form: "ALTER TABLE … ALTER [COLUMN] … SET NOT NULL",
      probes: [
        "ALTER TABLE t ALTER COLUMN a SET NOT NULL;",
        "ALTER TABLE t ALTER b SET NOT NULL;",
        "ALTER TABLE t ALTER COLUMN c SET NOT NULL ON CONFLICT FAIL;",
      ],
      reference: doc("lang_altertable"),
      setup: tables,
    },
    {
      form: "ALTER TABLE … ALTER [COLUMN] … DROP NOT NULL",
      probes: [
        "ALTER TABLE t ALTER COLUMN a DROP NOT NULL;",
        "ALTER TABLE t ALTER b DROP NOT NULL;",
      ],
      reference: doc("lang_altertable"),
      setup: "CREATE TABLE t(a NOT NULL, b NOT NULL);",
    },
  ],
  title: "ALTER TABLE",
};

export const transactions: Section = {
  items: [
    {
      form: "BEGIN [TRANSACTION]",
      probes: ["BEGIN;", "BEGIN TRANSACTION;"],
      reference: doc("lang_transaction"),
    },
    {
      form: "BEGIN DEFERRED [TRANSACTION]",
      probes: ["BEGIN DEFERRED;", "BEGIN DEFERRED TRANSACTION;"],
      reference: doc("lang_transaction"),
      rejects: ["BEGIN DEFERRED IMMEDIATE;", "BEGIN IMMEDIATE EXCLUSIVE TRANSACTION;"],
    },
    {
      form: "BEGIN IMMEDIATE [TRANSACTION]",
      probes: ["BEGIN IMMEDIATE;", "BEGIN IMMEDIATE TRANSACTION;"],
      reference: doc("lang_transaction"),
    },
    {
      form: "BEGIN EXCLUSIVE [TRANSACTION]",
      probes: ["BEGIN EXCLUSIVE;", "BEGIN EXCLUSIVE TRANSACTION;"],
      reference: doc("lang_transaction"),
    },
    {
      form: "COMMIT [TRANSACTION]",
      oneDocument: true,
      probes: ["COMMIT;", "COMMIT TRANSACTION;"],
      reference: doc("lang_transaction"),
      setup: "BEGIN;",
    },
    {
      form: "END [TRANSACTION]",
      oneDocument: true,
      probes: ["END;", "END TRANSACTION;"],
      reference: doc("lang_transaction"),
      setup: "BEGIN;",
    },
    {
      form: "ROLLBACK [TRANSACTION]",
      oneDocument: true,
      probes: ["ROLLBACK;", "ROLLBACK TRANSACTION;"],
      reference: doc("lang_transaction"),
      setup: "BEGIN;",
    },
    {
      form: "ROLLBACK [TRANSACTION] TO [SAVEPOINT]",
      oneDocument: true,
      probes: [
        "ROLLBACK TO sp;",
        "ROLLBACK TO SAVEPOINT sp;",
        "ROLLBACK TRANSACTION TO sp;",
        "ROLLBACK TRANSACTION TO SAVEPOINT sp;",
      ],
      reference: doc("lang_savepoint"),
      rejects: ["ROLLBACK TO;", "ROLLBACK TO TRANSACTION sp;", "ROLLBACK SAVEPOINT sp;"],
      setup: "SAVEPOINT sp;",
    },
    { form: "SAVEPOINT", probes: ["SAVEPOINT sp1;"], reference: doc("lang_savepoint") },
    {
      form: "RELEASE [SAVEPOINT]",
      oneDocument: true,
      probes: ["RELEASE sp;", "RELEASE SAVEPOINT sp;"],
      reference: doc("lang_savepoint"),
      setup: "SAVEPOINT sp;",
    },
  ],
  title: "Transactions",
};

export const databaseStatements: Section = {
  items: [
    {
      form: "ATTACH [DATABASE]",
      probes: [
        "ATTACH ':memory:' AS a1;",
        "ATTACH DATABASE ':memory:' AS a2;",
        "ATTACH ':mem' || 'ory:' AS a3;",
      ],
      reference: doc("lang_attach"),
      rejects: [
        "ATTACH ':memory:';",
        "ATTACH ':memory:' AS CAST;",
        "ATTACH ':memory:' AS RAISE;",
        "ATTACH ':memory:' a4;",
        "ATTACH ':memory:' AS a4.b;",
        "ATTACH ':memory:' AS a4 KEY;",
      ],
    },
    {
      form: "DETACH [DATABASE]",
      oneDocument: true,
      probes: ["DETACH aux;", "DETACH DATABASE aux;"],
      reference: doc("lang_detach"),
      rejects: [
        "DETACH CAST;",
        "DETACH;",
        "DETACH aux.x;",
        "DETACH aux KEY 'k';",
        "DETACH count(*);",
        "DETACH nofunction();",
      ],
      setup: attached,
    },
    { form: "ANALYZE", probes: ["ANALYZE;"], reference: doc("lang_analyze"), setup: tables },
    {
      form: "ANALYZE schema",
      oneDocument: true,
      probes: ["ANALYZE main;", "ANALYZE aux;"],
      reference: doc("lang_analyze"),
      setup: attached,
    },
    {
      form: "ANALYZE [schema.]table-or-index",
      probes: ["ANALYZE t;", "ANALYZE main.t;", "ANALYZE t_a;", "ANALYZE main.t_a;"],
      reference: doc("lang_analyze"),
      setup: tables,
    },
    { form: "REINDEX", probes: ["REINDEX;"], reference: doc("lang_reindex"), setup: tables },
    {
      form: "REINDEX collation-name",
      probes: ["REINDEX NOCASE;"],
      reference: doc("lang_reindex"),
      setup: tables,
    },
    {
      form: "REINDEX [schema.]table-or-index",
      probes: ["REINDEX t;", "REINDEX main.t;", "REINDEX t_a;", "REINDEX main.t_a;"],
      reference: doc("lang_reindex"),
      setup: tables,
    },
    {
      form: "REINDEX EXPRESSIONS",
      probes: ["REINDEX EXPRESSIONS;"],
      reference: doc("lang_reindex"),
      setup: `${tables}\nCREATE INDEX t_ex ON t(a + 1);`,
    },
    { form: "VACUUM", probes: ["VACUUM;"], reference: doc("lang_vacuum"), setup: tables },
    {
      form: "VACUUM schema",
      oneDocument: true,
      probes: ["VACUUM main;", "VACUUM aux;"],
      reference: doc("lang_vacuum"),
      setup: attached,
    },
    {
      form: "VACUUM INTO",
      note: "An empty file name is a private temporary database, so the probes leave no file behind.",
      probes: ["VACUUM INTO '';", "VACUUM main INTO '';"],
      reference: `${doc("lang_vacuum")}#vacuuminto`,
      rejects: ["VACUUM INTO;", "VACUUM main INTO;"],
      setup: tables,
    },
  ],
  title: "Databases and maintenance",
};
