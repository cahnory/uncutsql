// Attached schemas in replay (ADR 0077 Decisions 4 and 5), against node:sqlite.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, languageService, sqliteModel, toDatabaseSchema } from "../src/index.ts";
import { checked } from "./fit-verdict.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const combined = (documents: readonly string[]) => dialect.combineSchemas!(documents.map(parse));
const model = (...documents: string[]) => Effect.runSync(toDatabaseSchema(combined(documents)));
const refusals = (...documents: string[]) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(combined(documents))));
  return Result.isSuccess(result)
    ? []
    : (result.failure as SchemaDiffError).diagnostics.map(({ code, message }) => ({
        code,
        message,
      }));
};
const codes = (...documents: string[]) => refusals(...documents).map(({ code }) => code);

/** The message of SQLite on `sql`, or `undefined` when it runs. */
const engine = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  } finally {
    database.close();
  }
};

/** Both accept the script. */
const accepted = (sql: string) => {
  assert.equal(engine(sql), undefined, sql);
  assert.deepEqual(refusals(sql), [], sql);
};

/** SQLite refuses the script with `message`, and replay with the code and that message. */
const refused = (sql: string, code: string, message: string) => {
  assert.equal(engine(sql)?.toLowerCase(), message.toLowerCase(), sql);
  const found = refusals(sql);
  assert.deepEqual(
    found.map((item) => item.code),
    [code],
    sql,
  );
  assert.ok(found[0]!.message.toLowerCase().endsWith(message.toLowerCase()), found[0]!.message);
};

const aux = "ATTACH ':memory:' AS aux;";
const two = `${aux} ATTACH ':memory:' AS b2;`;
const setup = `CREATE TABLE t (a, b); ${aux} CREATE TABLE aux.x (a);`;

test("ATTACH takes any expression as SQLite does, and folds its name", () => {
  for (const sql of [
    "ATTACH ':memory:' AS aux;",
    "ATTACH DATABASE ':mem' || 'ory:' AS Aux; DETACH AUX;",
    // A bare identifier is a string; this one names no file on disk.
    `ATTACH ":memory:" AS aux;`,
    `ATTACH (":memory:") AS aux;`,
  ]) {
    accepted(sql);
  }
  assert.deepEqual(codes("ATTACH nope || 'a' AS aux;"), ["UndeclaredColumn"]);
  assert.deepEqual(codes("ATTACH (SELECT a FROM nope) AS aux;"), ["UndeclaredTable"]);
  assert.equal(engine("ATTACH nope || 'a' AS aux;"), "no such column: nope");
});

test("ATTACH refuses a name in use", () => {
  for (const name of ["main", "temp", "AUX"]) {
    refused(
      `${aux} ATTACH ':memory:' AS ${name};`,
      "DuplicateNamespace",
      `database ${name} is already in use`,
    );
  }
  // Planner decision 2: objects declared in the schema without ATTACH.
  assert.deepEqual(codes(`CREATE TABLE aux.t (a); ${aux}`), ["DuplicateNamespace"]);
});

test("ATTACH refuses an eleventh database", () => {
  const ten = Array.from({ length: 10 }, (_item, index) => `ATTACH '' AS a${index};`).join("");
  accepted(ten);
  refused(`${ten} ATTACH '' AS a10;`, "IncompatibleChange", "too many attached databases - max 10");
});

test("statements in an attached schema apply to its known objects", () => {
  const script = `${setup}
    CREATE INDEX aux.xa ON x (a);
    CREATE VIEW aux.v AS SELECT a FROM x;
    CREATE TRIGGER aux.g AFTER INSERT ON x BEGIN DELETE FROM x; END;
    CREATE TABLE aux.y AS SELECT a FROM x;
    INSERT INTO aux.x VALUES (1); UPDATE aux.x SET a = 2; DELETE FROM aux.x; SELECT a FROM aux.v;
    ALTER TABLE aux.y ADD COLUMN b;
    ALTER TABLE aux.y RENAME COLUMN b TO c;
    ALTER TABLE aux.y DROP COLUMN c;
    ALTER TABLE aux.y RENAME TO z;
    PRAGMA aux.user_version;
    ANALYZE aux; ANALYZE aux.x; REINDEX aux.x; REINDEX aux.xa; VACUUM aux;
    DROP TRIGGER aux.g; DROP VIEW aux.v; DROP INDEX aux.xa; DROP TABLE aux.z; DROP TABLE x;`;
  accepted(script);
  assert.deepEqual(model(script), model("CREATE TABLE t (a, b);"));
});

test("an unqualified name resolves in temp, main, then the attached schemas in attach order", () => {
  const tables = `${two} CREATE TABLE b2.n (b); CREATE TABLE aux.n (a); CREATE TABLE b2.only (c);`;
  accepted(`${tables} SELECT a FROM n; SELECT c FROM only; DROP TABLE n; SELECT b FROM n;`);
  assert.deepEqual(codes(`${tables} SELECT b FROM n;`), ["UndeclaredColumn"]);
  accepted(`${tables} CREATE TABLE n (m); SELECT m FROM n;`);
  // A schema detached and attached again searches last.
  accepted(`${tables} DETACH aux; ${aux} CREATE TABLE aux.n (a); SELECT b FROM n;`);
  accepted(
    `${tables} CREATE TEMP TRIGGER g AFTER INSERT ON n BEGIN SELECT new.a; END; DROP TRIGGER g;`,
  );
  accepted(`${two} REINDEX aux.sqlite_schema;`);
  assert.deepEqual(codes(`${aux} REINDEX aux;`), ["NotModelledYet"]);
  assert.equal(engine(`${aux} REINDEX aux;`), "unable to identify the object to be reindexed");
});

test("an index and a trigger target are in the schema of their name", () => {
  refused(`${setup} CREATE INDEX i ON x (a);`, "UndeclaredTable", "no such table: main.x");
  refused(
    `${setup} CREATE TRIGGER g AFTER INSERT ON x BEGIN SELECT 1; END;`,
    "UndeclaredTable",
    "no such table: main.x",
  );
});

test("a view or trigger outside temp reads its own schema only", () => {
  for (const [statement, name, database] of [
    ["CREATE VIEW v AS SELECT * FROM aux.x", "view v", "aux"],
    ["CREATE VIEW v AS SELECT (SELECT a FROM aux.x)", "view v", "aux"],
    ["CREATE VIEW v AS SELECT * FROM temp.p", "view v", "temp"],
    ["CREATE VIEW aux.v AS SELECT * FROM main.t", "view v", "main"],
    ["CREATE TRIGGER g AFTER INSERT ON aux.x BEGIN SELECT 1; END", "trigger g", "aux"],
    ["CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT * FROM aux.x; END", "trigger g", "aux"],
    ["CREATE TRIGGER aux.g AFTER INSERT ON main.t BEGIN SELECT 1; END", "trigger g", "main"],
  ] as const) {
    refused(
      `${setup} CREATE TEMP TABLE p (a); ${statement};`,
      "IncompatibleChange",
      `${name} cannot reference objects in database ${database}`,
    );
  }
  accepted(`${setup}
    CREATE TEMP VIEW v AS SELECT * FROM aux.x, main.t;
    CREATE TEMP TRIGGER g AFTER INSERT ON aux.x BEGIN SELECT a FROM main.t; END;
    CREATE VIEW w AS SELECT * FROM main.t;
    DROP VIEW v; DROP TRIGGER g;`);
  // With no database attached, replay does not check the schema of a reference.
  assert.deepEqual(refusals("CREATE TABLE aux.t (a); CREATE VIEW v AS SELECT a FROM aux.t;"), []);
});

test("DETACH removes the schema and its objects", () => {
  accepted(`${setup} DETACH DATABASE aux; ${aux} CREATE TABLE aux.x (b); SELECT b FROM aux.x;`);
  for (const statement of ["SELECT * FROM x", "SELECT * FROM aux.sqlite_schema"]) {
    assert.deepEqual(codes(`${setup} DETACH aux; ${statement};`), ["UndeclaredTable"], statement);
    assert.notEqual(engine(`${setup} DETACH aux; ${statement};`), undefined, statement);
  }
});

test("DETACH refuses main, temp and a database that is not attached", () => {
  for (const name of ["main", "temp"]) {
    assert.deepEqual(refusals(`DETACH ${name};`), [
      { code: "IncompatibleChange", message: `DETACH ${name}: cannot detach database ${name}` },
    ]);
  }
  assert.equal(engine("DETACH main;"), "cannot detach database main");
  refused("DETACH nope;", "UndeclaredNamespace", "no such database: nope");
});

test("DETACH refuses a database that the open transaction read or wrote", () => {
  const view = "CREATE TEMP VIEW tv AS SELECT * FROM aux.x;";
  for (const script of [
    "BEGIN; SELECT * FROM aux.x;",
    "BEGIN; SELECT * FROM x;",
    "BEGIN; INSERT INTO aux.x VALUES (1);",
    "BEGIN; CREATE TABLE aux.y (a);",
    "BEGIN; CREATE TABLE IF NOT EXISTS aux.x (a);",
    "BEGIN; DROP TABLE IF EXISTS aux.nope;",
    "BEGIN; ANALYZE;",
    "BEGIN; PRAGMA aux.user_version;",
    "BEGIN; PRAGMA table_info(t);",
    "BEGIN; SELECT * FROM aux.sqlite_schema;",
    `${view} BEGIN; SELECT * FROM tv;`,
    "CREATE TEMP TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO x VALUES (1); END; BEGIN; INSERT INTO t VALUES (1, 2);",
    "SAVEPOINT s; SELECT * FROM aux.x;",
    "BEGIN; SAVEPOINT s; SELECT * FROM aux.x; ROLLBACK TO s;",
    "BEGIN; SAVEPOINT s; SELECT * FROM aux.x; RELEASE s;",
    "BEGIN IMMEDIATE;",
    "BEGIN EXCLUSIVE;",
  ]) {
    // The view is dropped after, so that the end of the document accepts it.
    const drop = script.startsWith(view) ? "DROP VIEW tv;" : "";
    const trigger = script.includes("TRIGGER") ? "DROP TRIGGER g;" : "";
    refused(
      `${setup} ${script} DETACH aux; ${drop}${trigger}`,
      "IncompatibleChange",
      "database aux is locked",
    );
  }
});

test("DETACH is free after the transaction and for a database it did not touch", () => {
  for (const script of [
    "SELECT * FROM aux.x;",
    "BEGIN; SELECT * FROM aux.x; COMMIT;",
    "BEGIN; SELECT * FROM aux.x; ROLLBACK;",
    "SAVEPOINT s; SELECT * FROM aux.x; RELEASE s;",
    "BEGIN;",
    "SAVEPOINT s;",
    "BEGIN; SELECT * FROM t; CREATE TABLE u (a); ANALYZE t; PRAGMA user_version; PRAGMA aux.cache_size;",
    "BEGIN; CREATE TEMP VIEW tv AS SELECT * FROM aux.x; DROP VIEW tv;",
    "BEGIN; EXPLAIN SELECT * FROM aux.x;",
    "BEGIN; DROP TABLE IF EXISTS t;",
  ]) {
    accepted(`${setup} ${script} DETACH aux;`);
  }
  accepted(`BEGIN IMMEDIATE; ${aux} DETACH aux; COMMIT;`);
});

test("a temp view or trigger stays after DETACH, and its references are unresolved", () => {
  for (const object of [
    "CREATE TEMP VIEW tv AS SELECT * FROM aux.x",
    "CREATE TEMP TRIGGER g AFTER INSERT ON aux.x BEGIN SELECT 1; END",
  ]) {
    assert.equal(engine(`${setup} ${object}; DETACH aux;`), undefined);
    assert.deepEqual(codes(`${setup} ${object}; DETACH aux;`), ["UndeclaredTable"], object);
  }
  accepted(`${setup} CREATE TEMP VIEW tv AS SELECT * FROM aux.x; DETACH aux; DROP VIEW tv;`);
  // SQLite reparses the view around a rename, and does not find what it reads.
  const rename = `${setup} CREATE TEMP VIEW tv AS SELECT * FROM aux.x; DETACH aux; ALTER TABLE t RENAME TO u;`;
  assert.equal(engine(rename), "error in view tv: no such table: aux.x");
  assert.ok(codes(rename).includes("DependentObject"));
});

test("rollbacks keep the attachments and restore their known objects", () => {
  // Attached inside the transaction, and still attached after the rollback.
  refused(
    `BEGIN; ${aux} CREATE TABLE aux.x (a); ROLLBACK; ${aux}`,
    "DuplicateNamespace",
    "database aux is already in use",
  );
  accepted(`BEGIN; ${aux} CREATE TABLE aux.x (a); ROLLBACK; CREATE TABLE aux.x (b);`);
  accepted(`${setup} BEGIN; DROP TABLE aux.x; ROLLBACK; SELECT a FROM aux.x;`);
  accepted(`${setup} SAVEPOINT s; CREATE TABLE aux.y (a); ROLLBACK TO s; CREATE TABLE aux.y (b);`);
});

test("a rollback does not bring back a detached schema", () => {
  const script = `${setup} BEGIN; DETACH aux; ROLLBACK;`;
  accepted(`${script} ${aux}`);
  assert.deepEqual(codes(`${script} SELECT a FROM aux.x;`), ["UndeclaredTable"]);
  assert.notEqual(engine(`${script} SELECT a FROM aux.x;`), undefined);
  const again = `${setup} SAVEPOINT s; DETACH aux; ${aux} ROLLBACK TO s;`;
  accepted(`${again} CREATE TABLE aux.x (b);`);
});

test("EXPLAIN ATTACH and EXPLAIN DETACH change nothing", () => {
  accepted(`EXPLAIN ${aux} ${aux}`);
  accepted(`${setup} EXPLAIN DETACH aux; SELECT a FROM aux.x; DETACH aux;`);
  accepted("EXPLAIN DETACH nope; EXPLAIN DETACH main; EXPLAIN ATTACH '' AS main;");
  accepted(`${setup} BEGIN; EXPLAIN DETACH aux; SELECT a FROM aux.x;`);
  assert.deepEqual(codes("EXPLAIN ATTACH (SELECT a FROM nope) AS q;"), ["UndeclaredTable"]);
});

test("attachments end with their document", () => {
  const first = `${setup} CREATE INDEX aux.xa ON x (a);`;
  assert.deepEqual(model(first, "SELECT a FROM t;"), model("CREATE TABLE t (a, b);"));
  assert.deepEqual(codes(first, "SELECT a FROM aux.x;"), ["UndeclaredTable"]);
  assert.deepEqual(codes(first, "DETACH aux;"), ["UndeclaredNamespace"]);
  assert.deepEqual(refusals(first, aux), []);
  assert.deepEqual(model(first), model("CREATE TABLE t (a, b);"));
});

test("a temp object that reads an attached schema at the end of its document is refused", () => {
  for (const object of [
    "CREATE TEMP VIEW tv AS SELECT * FROM aux.x",
    "CREATE TEMP VIEW tv AS SELECT * FROM x",
    "CREATE TEMP TRIGGER g AFTER INSERT ON aux.x BEGIN SELECT 1; END",
    "CREATE TEMP TRIGGER g AFTER INSERT ON t BEGIN SELECT * FROM aux.x; END",
  ]) {
    for (const documents of [[`${setup} ${object};`], [`${setup} ${object};`, "SELECT 1;"]]) {
      const result = Effect.runSync(Effect.flip(toDatabaseSchema(combined(documents))));
      assert.deepEqual(
        (result as SchemaDiffError).diagnostics.map(({ code, statement }) => [code, statement]),
        [["DependentObject", 3]],
        object,
      );
    }
  }
});

test("data statements on known attached tables lower to flows", () => {
  const flows = Effect.runSync(
    sqliteModel().toDataFlow(parse(`${setup} INSERT INTO aux.x VALUES (1); DETACH aux;`)),
  );
  assert.equal(flows.at(-2)!._tag, "DataFlow");
  assert.match(JSON.stringify(flows.at(-2)), /"catalog":"aux","name":"x"/);
  assert.deepEqual(flows.at(-1), { _tag: "StructureFlow", statement: 4, steps: [] });
});

test("the language service reads ANALYZE of an attached database as no table", () => {
  const source = `${aux} ANALYZE aux; DETACH aux;`;
  const { diagnostics, occurrences } = languageService.analyze(source);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(occurrences ?? [], []);
});

// The attached file has objects replay cannot see (ADR 0077 Decisions 4.2 and 4.4).
const open = "CREATE TABLE t (a, b); ATTACH ':memory:' AS aux;";

test("statements on an unseen object of an attached schema are accepted", () => {
  for (const script of [
    "SELECT * FROM aux.x; SELECT c, rowid FROM aux.x WHERE d = 1;",
    "INSERT INTO aux.x VALUES (1); INSERT INTO aux.x (c) SELECT a FROM t RETURNING *;",
    "UPDATE aux.x SET c = 1 WHERE d; DELETE FROM aux.x WHERE rowid = 1;",
    "CREATE TEMP VIEW v AS SELECT c FROM aux.x; SELECT * FROM v; DROP VIEW v;",
    "INSERT INTO t SELECT c, d FROM aux.x;",
    "CREATE TABLE y AS SELECT 1 AS n FROM aux.x;",
    "SELECT * FROM aux.sqlite_sequence; ANALYZE aux.x; REINDEX aux.x;",
    "DROP TABLE aux.x; DROP VIEW aux.v; DROP INDEX aux.i; DROP TRIGGER aux.g;",
    "DROP TABLE IF EXISTS aux.x; CREATE TABLE aux.x (z); SELECT z FROM aux.x;",
    "ALTER TABLE aux.x ADD COLUMN c; ALTER TABLE aux.x DROP COLUMN d; ALTER TABLE aux.x RENAME COLUMN e TO f; ALTER TABLE aux.x ALTER COLUMN c SET NOT NULL; SELECT anything FROM aux.x;",
    "CREATE INDEX aux.i ON x (c); SELECT c FROM x INDEXED BY i; DROP INDEX aux.i; DROP TABLE x;",
    "CREATE INDEX aux.i ON x (c); CREATE INDEX IF NOT EXISTS aux.i ON x (c);",
    "CREATE TRIGGER aux.g AFTER INSERT ON x BEGIN DELETE FROM y; END; INSERT INTO x VALUES (1); DROP TRIGGER aux.g;",
    "CREATE TRIGGER aux.g INSTEAD OF INSERT ON w BEGIN SELECT 1; END; SELECT * FROM w; DROP VIEW w;",
    "CREATE TEMP TRIGGER g AFTER INSERT ON aux.x BEGIN SELECT new.c; END; DROP TRIGGER g;",
  ]) {
    assert.deepEqual(refusals(`${open} ${script}`), [], script);
  }
});

test("a dropped or renamed unseen name is followed", () => {
  for (const script of [
    "DROP TABLE aux.x; SELECT * FROM aux.x;",
    "DROP VIEW aux.x; INSERT INTO aux.x VALUES (1);",
    "DROP INDEX aux.x; SELECT * FROM aux.x;",
    "ALTER TABLE aux.x RENAME TO y; SELECT * FROM aux.x;",
    "DROP TABLE aux.x; DROP TABLE aux.x;",
    "DROP TRIGGER aux.g; DROP TRIGGER aux.g;",
    "CREATE TEMP VIEW v AS SELECT * FROM aux.x; DROP TABLE aux.x;",
  ]) {
    assert.equal(codes(`${open} ${script}`).length, 1, script);
  }
  assert.deepEqual(codes(`${open} DROP TABLE aux.x; SELECT * FROM aux.x;`), ["UndeclaredTable"]);
  const renamed = `${open} ALTER TABLE aux.x RENAME TO y;`;
  assert.deepEqual(
    refusals(`${renamed} SELECT c FROM y; ALTER TABLE y RENAME TO z; DROP TABLE z;`),
    [],
  );
  assert.deepEqual(codes(`${renamed} CREATE TABLE aux.y (a);`), ["RelationNameCollision"]);
  // A temp view follows the rename, as in SQLite.
  assert.deepEqual(
    refusals(
      `${open} CREATE TEMP VIEW v AS SELECT * FROM aux.x; ALTER TABLE aux.x RENAME TO y; ALTER TABLE main.t RENAME TO u; DROP VIEW v;`,
    ),
    [],
  );
  assert.deepEqual(codes(`${open} CREATE TABLE y AS SELECT * FROM aux.x;`), ["NotModelledYet"]);
  assert.deepEqual(codes(`${open} CREATE TABLE y AS SELECT c FROM aux.x;`), ["NotModelledYet"]);
});

test("an unqualified name that resolves nowhere is not modelled while a database is attached", () => {
  for (const statement of [
    "SELECT * FROM x",
    "INSERT INTO x VALUES (1)",
    "UPDATE x SET a = 1",
    "DELETE FROM x",
    "DROP TABLE x",
    "DROP TABLE IF EXISTS x",
    "DROP VIEW IF EXISTS x",
    "DROP INDEX x",
    "DROP TRIGGER IF EXISTS x",
    "ALTER TABLE x ADD COLUMN c",
    "ALTER TABLE x RENAME TO y",
    "CREATE INDEX i ON x (a)",
    "CREATE TRIGGER g AFTER INSERT ON x BEGIN SELECT 1; END",
    "CREATE TEMP TRIGGER g AFTER INSERT ON x BEGIN SELECT 1; END",
    "ANALYZE x",
    "REINDEX x",
  ]) {
    const found = refusals(`${open} ${statement};`);
    assert.deepEqual(
      found.map(({ code }) => code),
      ["NotModelledYet"],
      statement,
    );
    assert.match(found[0]!.message, /qualify names of attached databases/, statement);
    const alone = codes(`CREATE TABLE t (a, b); ${statement};`);
    assert.ok(!alone.includes("NotModelledYet"), statement);
  }
  assert.deepEqual(codes("SELECT * FROM x;"), ["UndeclaredTable"]);
});

test("rollbacks, DETACH and the end of a document cover the unknown part", () => {
  // Rollback brings back what was dropped or renamed, and forgets the new name.
  accepted(`ATTACH ':memory:' AS aux; BEGIN; CREATE TABLE aux.y (a); ROLLBACK; DETACH aux;`);
  assert.deepEqual(
    refusals(
      `${open} BEGIN; DROP TABLE aux.x; ALTER TABLE aux.y RENAME TO z; DROP TRIGGER aux.g; ROLLBACK; SELECT * FROM aux.x, aux.y; DROP TRIGGER aux.g; CREATE TABLE aux.z (a);`,
    ),
    [],
  );
  assert.deepEqual(refusals(`BEGIN; ${aux} DROP TABLE aux.x; ROLLBACK; SELECT * FROM aux.x;`), []);
  // DETACH forgets the unknown part, and ends the drops.
  assert.deepEqual(
    refusals(`${open} DROP TABLE aux.x; DETACH aux; ${aux} SELECT * FROM aux.x;`),
    [],
  );
  assert.deepEqual(codes(`${open} DETACH aux; SELECT * FROM aux.x;`), ["UndeclaredTable"]);
  for (const statement of ["SELECT * FROM aux.x", "DROP TABLE aux.x", "ALTER TABLE aux.x ADD c"]) {
    assert.deepEqual(
      codes(`${open} BEGIN; ${statement}; DETACH aux;`),
      ["IncompatibleChange"],
      statement,
    );
  }
  for (const object of [
    "CREATE TEMP VIEW v AS SELECT * FROM aux.x",
    "CREATE TEMP TRIGGER g AFTER INSERT ON aux.x BEGIN SELECT 1; END",
    "CREATE TEMP TRIGGER g AFTER INSERT ON t BEGIN SELECT * FROM aux.x; END",
  ]) {
    assert.deepEqual(codes(`${open} ${object}; DETACH aux;`), ["UndeclaredTable"], object);
    assert.deepEqual(codes(`${open} ${object};`), ["DependentObject"], object);
  }
  assert.deepEqual(codes(`${open} SELECT * FROM aux.x;`, "SELECT * FROM aux.x;"), [
    "UndeclaredTable",
  ]);
  assert.deepEqual(model(`${open} CREATE INDEX aux.i ON x (c);`), model("CREATE TABLE t (a, b);"));
});

test("a temp trigger's unqualified target is the name that SQLite resolves, opaque or not", () => {
  for (const target of ["CREATE INDEX aux.i ON x (c);", "ALTER TABLE aux.y RENAME TO x;"]) {
    for (const trigger of [
      "CREATE TEMP TRIGGER g AFTER INSERT ON x BEGIN SELECT 1; END;",
      "CREATE TRIGGER temp.g AFTER INSERT ON x BEGIN SELECT 1; END;",
    ]) {
      assert.deepEqual(refusals(`${open} ${target} ${trigger} DROP TRIGGER g;`), [], trigger);
    }
  }
  // The target is `aux.n`, the first of the attached schemas that has it, not `b2.n`.
  accepted(
    `${two} CREATE TABLE b2.n (b); CREATE TABLE aux.n (a); CREATE TRIGGER temp.g AFTER INSERT ON n BEGIN SELECT new.a; END; DROP TRIGGER g;`,
  );
  const dropped = `${two} CREATE TABLE b2.n (b); CREATE TABLE aux.n (a); CREATE TRIGGER temp.g AFTER INSERT ON n BEGIN SELECT new.a; END; DROP TABLE aux.n; DROP TRIGGER temp.g;`;
  assert.notEqual(engine(dropped), undefined);
  assert.deepEqual(codes(dropped), ["UndeclaredTrigger"]);
});

test("INDEXED BY accepts an index that an attached file may have on an opaque table only", () => {
  for (const statement of [
    "SELECT * FROM aux.x INDEXED BY i",
    "UPDATE aux.x INDEXED BY i SET c = 1",
    "DELETE FROM aux.x INDEXED BY i",
  ]) {
    assert.deepEqual(refusals(`${open} ${statement};`), [], statement);
    assert.deepEqual(
      codes(`${open} CREATE INDEX aux.i ON x (c); DROP INDEX aux.i; ${statement};`),
      ["UndeclaredIndex"],
      statement,
    );
  }
  assert.deepEqual(codes(`${open} CREATE TABLE aux.w (a); SELECT * FROM aux.w INDEXED BY i;`), [
    "UndeclaredIndex",
  ]);
  // The name of a known table of the schema is not an index.
  assert.deepEqual(
    codes(`${open} CREATE INDEX aux.i ON x (c); SELECT * FROM aux.x INDEXED BY x;`),
    ["UndeclaredIndex"],
  );
});

test("a rollback after DETACH leaves the temp objects of the detached schema unresolved", () => {
  const objects = [
    ["CREATE TEMP VIEW v AS SELECT * FROM aux.x", "DROP VIEW v"],
    ["CREATE TEMP TRIGGER g AFTER INSERT ON aux.x BEGIN SELECT 1; END", "DROP TRIGGER g"],
    ["CREATE TEMP TRIGGER g AFTER INSERT ON t BEGIN SELECT * FROM aux.x; END", "DROP TRIGGER g"],
  ] as const;
  for (const [object, drop] of objects) {
    for (const rollback of [
      "BEGIN; DETACH aux; ROLLBACK;",
      "SAVEPOINT s; DETACH aux; ROLLBACK TO s;",
    ]) {
      assert.deepEqual(codes(`${open} ${object}; ${rollback}`), ["UndeclaredTable"], object);
      assert.deepEqual(refusals(`${open} ${object}; ${rollback} ${drop};`), [], object);
    }
    // Attached again before the rollback: the rollback leaves that attachment in place.
    assert.deepEqual(
      refusals(`${open} ${object}; BEGIN; DETACH aux; ${aux} ROLLBACK; ${drop};`),
      [],
      object,
    );
  }
  assert.deepEqual(
    codes(
      `${open} DROP INDEX aux.x; DETACH aux; ${aux} CREATE TEMP VIEW v AS SELECT * FROM aux.x; DETACH aux;`,
    ),
    ["UndeclaredTable"],
  );
});

test("a trigger dropped with its table or view is known as dropped", () => {
  assert.notEqual(
    engine(
      `${aux} CREATE TABLE aux.x (a); CREATE TRIGGER aux.g AFTER INSERT ON x BEGIN SELECT 1; END; DROP TABLE aux.x; DROP TRIGGER aux.g;`,
    ),
    undefined,
  );
  assert.deepEqual(
    codes(
      `${aux} CREATE TABLE aux.x (a); CREATE TRIGGER aux.g AFTER INSERT ON x BEGIN SELECT 1; END; DROP TABLE aux.x; DROP TRIGGER aux.g;`,
    ),
    ["UndeclaredTrigger"],
  );
  assert.deepEqual(
    codes(
      `${aux} CREATE VIEW aux.v AS SELECT 1 AS a; CREATE TRIGGER aux.g INSTEAD OF INSERT ON v BEGIN SELECT 1; END; DROP VIEW aux.v; DROP TRIGGER aux.g;`,
    ),
    ["UndeclaredTrigger"],
  );
  accepted(
    `${aux} CREATE TABLE aux.x (a); CREATE TRIGGER aux.g AFTER INSERT ON x BEGIN SELECT 1; END; BEGIN; DROP TABLE aux.x; ROLLBACK; DROP TRIGGER aux.g;`,
  );
});

test("CREATE TRIGGER on a relation of known kind checks that kind", () => {
  assert.deepEqual(
    codes(
      `${open} CREATE INDEX aux.i ON x (c); CREATE TRIGGER aux.g INSTEAD OF INSERT ON x BEGIN SELECT 1; END; DROP TABLE aux.x;`,
    ),
    ["InvalidTrigger"],
  );
  assert.deepEqual(
    codes(
      `${open} CREATE TRIGGER aux.g INSTEAD OF INSERT ON w BEGIN SELECT 1; END; CREATE TRIGGER aux.h AFTER INSERT ON w BEGIN SELECT 1; END;`,
    ),
    ["InvalidTrigger"],
  );
  assert.deepEqual(
    refusals(
      `${open} CREATE TRIGGER aux.g AFTER INSERT ON x BEGIN SELECT 1; END; DROP TABLE aux.x;`,
    ),
    [],
  );
});

const flowsOf = (sql: string) => Effect.runSync(sqliteModel().toDataFlow(parse(sql)));
const lastFlow = (sql: string) => {
  const flow = flowsOf(sql).at(-1)!;
  assert.equal(flow._tag, "DataFlow", sql);
  return flow as Extract<typeof flow, { _tag: "DataFlow" }>;
};
const unseenTable = { catalog: "aux", name: "x" };

test("reads and writes of an unseen table are opaque flows", () => {
  const select = lastFlow(`${open} SELECT c FROM aux.x;`);
  assert.deepEqual(select.reads, [{ column: "c", table: unseenTable }]);
  assert.deepEqual(select.rows, { shape: { _tag: "Opaque" }, sources: [unseenTable] });
  for (const statement of [
    "INSERT INTO aux.x VALUES (1)",
    "INSERT INTO aux.x (c) SELECT a FROM t",
    "UPDATE aux.x SET c = 1 WHERE d = 2",
    "DELETE FROM aux.x",
  ]) {
    const flow = lastFlow(`${open} ${statement};`);
    assert.deepEqual(flow.target, unseenTable, statement);
    assert.equal(flow.rows.shape._tag, "Opaque", statement);
    assert.equal(flow.mayAbort, true, statement);
    assert.equal(flow.domains, undefined, statement);
    assert.notEqual(flow.reads, "every table", statement);
    assert.deepEqual(flow.sideWrites, [], statement);
  }
  const copied = lastFlow(`${open} INSERT INTO t SELECT c, d FROM aux.x;`);
  assert.deepEqual(
    copied.assignments.map(({ value }) => value._tag),
    ["Opaque", "Opaque"],
  );
  const fired = lastFlow(
    `${open} CREATE TRIGGER aux.g AFTER INSERT ON w BEGIN INSERT INTO x VALUES (1); END; INSERT INTO aux.w VALUES (1);`,
  );
  assert.deepEqual(fired.sideWrites, [unseenTable]);
  // The first write of a document takes the lock, a DROP of an unseen table included.
  assert.ok(
    flowsOf(`${aux} DROP TABLE aux.x;`)
      .at(-1)!
      .costs?.some((item) => item._tag === "Lock"),
  );
});

test("core checks accept flows on attached tables, and ask no fit question about one", () => {
  const before = "CREATE TABLE s (v TEXT);";
  for (const migration of [
    "ATTACH '' AS aux; INSERT INTO aux.x SELECT v FROM s; UPDATE aux.x SET c = 1; DELETE FROM aux.x;",
    "ATTACH '' AS aux; CREATE TABLE aux.w (w INTEGER); INSERT INTO aux.w SELECT v FROM s; UPDATE aux.w SET w = 'x' || w;",
  ]) {
    const found = checked(before, migration, dialect.fitGuard);
    assert.deepEqual([found.fitGuards, found.refusals], [[], []], migration);
  }
});
