import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { decodeDatabaseSchema } from "@uncutsql/core";
import type { SemanticColumn } from "@uncutsql/core";

import { toDatabaseSchema } from "../src/database.ts";
import { schema } from "../src/schema.ts";
import { resolveTableColumns } from "../src/semantic-columns.ts";
import { resolveTableKeys } from "../src/semantic-keys.ts";

const known = <T>(value: T) => ({ status: "known", value }) as const;
const integer = {
  kind: "integer",
  maximum: "9223372036854775807",
  minimum: "-9223372036854775808",
  precision: { digits: 64, radix: 2 },
} as const;

const resolve = (sql: string) => {
  const parsed = Effect.runSync(schema.decode(sql).pipe(Effect.flatMap(toDatabaseSchema)));
  const restored = Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(parsed))));
  const resolveColumns = (input: typeof parsed) => {
    const { diagnostics, tables } = resolveTableKeys(input);
    assert.deepEqual(diagnostics, []);
    return resolveTableColumns(input.tables[0]!, tables[0]!.keys);
  };
  const columns = resolveColumns(parsed);
  assert.deepEqual(resolveColumns(restored), columns);
  return columns;
};

const ordinaryWrites = (nullable: boolean) => {
  const explicitNull = known(nullable ? "accepted" : "rejected");
  return {
    insert: {
      allowed: known(true),
      explicitNull,
      omission: known(nullable ? "allowed" : "required"),
    },
    update: { allowed: known(true), explicitNull },
  };
};

for (const [declaration, options, behavior] of [
  ["ID INTEGER PRIMARY KEY", "", "rowid"],
  ["ID INTEGER PRIMARY KEY ASC AUTOINCREMENT", "", "rowid"],
  ["ID 'InTeGeR', PRIMARY KEY(iD DESC)", "", "rowid"],
  ["ID INTEGER PRIMARY KEY", " STRICT", "rowid"],
  ["ID INTEGER PRIMARY KEY DESC", "", "nullable"],
  ["ID INTEGER PRIMARY KEY DESC", " STRICT", "required"],
  ["ID INT PRIMARY KEY", "", "nullable"],
  ["ID TEXT PRIMARY KEY", "", "nullable"],
  ["ID INTEGER(8) PRIMARY KEY", "", "nullable"],
  ["ID INTEGER PRIMARY KEY NOT NULL", "", "rowid"],
  ["ID INT PRIMARY KEY NOT NULL", "", "required"],
  ["ID INT PRIMARY KEY", " STRICT", "required"],
  ["ID INTEGER PRIMARY KEY", " WITHOUT ROWID", "required"],
  ["ID INTEGER PRIMARY KEY", " WITHOUT ROWID, STRICT", "required"],
  ["ID INTEGER, PRIMARY KEY(x DESC, id)", "", "nullable"],
  ["ID INTEGER, PRIMARY KEY(x DESC, id)", " STRICT", "required"],
  ["ID INTEGER, PRIMARY KEY(x DESC, id)", " WITHOUT ROWID", "required"],
] as const) {
  const sql = `CREATE TABLE T (X TEXT, ${declaration})${options}`;
  test(sql, () => {
    const [x, id] = resolve(sql);
    const rowid = behavior === "rowid";
    const nullable = behavior === "nullable";
    assert.deepEqual(id!.identity, { key: "id", table: { catalog: "main", name: "t" } });
    assert.equal(id!.name, "ID");
    assert.deepEqual(id!.readNullable, known(nullable));
    assert.deepEqual(id!.default, known("none"));
    assert.deepEqual(id!.computed, known(null));
    assert.deepEqual(id!.identityGeneration, known(rowid ? "by-default" : "none"));
    const writes = rowid
      ? {
          insert: {
            allowed: known(true),
            explicitNull: known("generates-value"),
            omission: known("allowed"),
          },
          update: { allowed: known(true), explicitNull: known("rejected") },
        }
      : ordinaryWrites(nullable);
    assert.deepEqual(id!.insert, writes.insert);
    assert.deepEqual(id!.update, writes.update);
    const xNullable = !declaration.includes("PRIMARY KEY(x") || nullable;
    assert.deepEqual(x!.readNullable, known(xNullable));
    assert.deepEqual(x!.insert, ordinaryWrites(xNullable).insert);
    assert.deepEqual(x!.identityGeneration, known("none"));
    if (rowid) {
      assert.deepEqual(id!.type, {
        declared: known(integer),
        enforcement: known("enforced"),
        possibleValues: known([integer]),
      });
    }

    using database = new DatabaseSync(":memory:");
    database.exec(sql);
    const select = database.prepare("SELECT id AS id FROM t ORDER BY id");
    const insertOmitted = "INSERT INTO t (x) VALUES ('x')";
    const insertNull = "INSERT INTO t (x, id) VALUES ('x', NULL)";
    if (rowid || nullable) {
      database.exec(`${insertOmitted}; ${insertNull}`);
      assert.deepEqual(
        select.all().map((row) => row.id),
        rowid ? [1, 2] : [null, null],
      );
    } else {
      assert.throws(() => database.exec(insertOmitted), /NOT NULL/);
      assert.throws(() => database.exec(insertNull), /NOT NULL/);
    }
    database.exec("DELETE FROM t; INSERT INTO t (x, id) VALUES ('x', 10); UPDATE t SET id = 44");
    assert.equal(select.get()!.id, declaration.startsWith("ID TEXT") ? "44" : 44);
    if (nullable) {
      database.exec("UPDATE t SET id = NULL");
      assert.equal(select.get()!.id, null);
    } else {
      assert.throws(
        () => database.exec("UPDATE t SET id = NULL"),
        rowid ? /datatype mismatch/ : /NOT NULL/,
      );
    }
  });
}

test("rowid allocation ignores column defaults and AUTOINCREMENT changes allocation history", () => {
  using database = new DatabaseSync(":memory:");
  for (const autoIncrement of [false, true]) {
    const sql = `CREATE TABLE t (id INTEGER PRIMARY KEY${autoIncrement ? " AUTOINCREMENT" : ""} DEFAULT 99)`;
    const [id] = resolve(sql);
    assert.deepEqual(id!.default, known("expression"));
    assert.deepEqual(id!.identityGeneration, known("by-default"));
    assert.deepEqual(id!.insert.omission, known("allowed"));
    database.exec(`${sql}; INSERT INTO t DEFAULT VALUES; INSERT INTO t (id) VALUES (NULL)`);
    const ids = database.prepare("SELECT id FROM t ORDER BY id");
    assert.deepEqual(
      ids.all().map(({ id }) => id),
      [1, 2],
    );
    database.exec("DELETE FROM t WHERE id = 2; INSERT INTO t DEFAULT VALUES");
    assert.deepEqual(
      ids.all().map(({ id }) => id),
      [1, autoIncrement ? 3 : 2],
    );
    database.exec("DROP TABLE t");
  }
});

test("rowid accepts signed 64-bit integer endpoints and rejects non-integer writes", () => {
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  for (const value of ["1.5", "'word'", "x'01'", "9223372036854775808"]) {
    assert.throws(() => database.exec(`INSERT INTO t VALUES (${value})`), /datatype mismatch/);
  }
  database.exec(`INSERT INTO t VALUES (${integer.minimum}), (${integer.maximum})`);
  const ids = database.prepare("SELECT CAST(id AS TEXT) AS id, typeof(id) AS storage FROM t");
  assert.deepEqual(
    ids.all().map(({ id, storage }) => [id, storage]),
    [
      [integer.minimum, "integer"],
      [integer.maximum, "integer"],
    ],
  );
  assert.throws(() => database.exec("UPDATE t SET id = 0.5"), /datatype mismatch/);
});

for (const [definition, defaultKind, omitted, explicitNull] of [
  ["INT", "none", null, null],
  ["INT DEFAULT NULL", "null", null, null],
  ["INT DEFAULT (1 / 0)", "expression", null, null],
  ["INT DEFAULT (abs(-9223372036854775808))", "expression", /integer overflow/, null],
  ["INT NOT NULL", "none", /NOT NULL/, /NOT NULL/],
  ["INT NOT NULL DEFAULT ((NULL))", "null", /NOT NULL/, /NOT NULL/],
  ["INT NOT NULL DEFAULT 5 DEFAULT NULL", "null", /NOT NULL/, /NOT NULL/],
  ["INT NOT NULL DEFAULT NULL DEFAULT (2 + 3)", "expression", 5, /NOT NULL/],
  ["INT NOT NULL DEFAULT (1 / 0)", "expression", /NOT NULL/, /NOT NULL/],
  ["INT NOT NULL ON CONFLICT REPLACE DEFAULT NULL", "null", /NOT NULL/, /NOT NULL/],
  ["INT NOT NULL ON CONFLICT REPLACE DEFAULT (2 + 3)", "expression", 5, 5],
  ["INT NOT NULL ON CONFLICT REPLACE DEFAULT (1 / 0)", "expression", /NOT NULL/, /NOT NULL/],
] as const) {
  const sql = `CREATE TABLE t (value ${definition}, marker TEXT)`;
  test(sql, () => {
    const [value] = resolve(sql);
    const nullable = !definition.includes("NOT NULL");
    assert.deepEqual(value!.readNullable, known(nullable));
    assert.deepEqual(value!.default, known(defaultKind));
    assert.deepEqual(value!.identityGeneration, known("none"));
    assert.deepEqual(value!.insert.allowed, known(true));
    assert.deepEqual(value!.update.allowed, known(true));
    const writes = ordinaryWrites(nullable);
    if (defaultKind === "expression") {
      assert.equal(value!.insert.omission.status, "conditional");
    } else {
      assert.deepEqual(value!.insert.omission, writes.insert.omission);
    }
    if (definition.includes("REPLACE") && defaultKind === "expression") {
      assert.equal(value!.insert.explicitNull.status, "conditional");
      assert.equal(value!.update.explicitNull.status, "conditional");
    } else {
      assert.deepEqual(value!.insert.explicitNull, writes.insert.explicitNull);
      assert.deepEqual(value!.update.explicitNull, writes.update.explicitNull);
    }

    using database = new DatabaseSync(":memory:");
    database.exec(sql);
    const select = database.prepare("SELECT value FROM t");
    const probe = (statement: string, result: number | RegExp | null) => {
      if (result instanceof RegExp) {
        assert.throws(() => database.exec(statement), result);
      } else {
        database.exec(statement);
        assert.equal(select.get()!.value, result);
      }
    };
    probe("INSERT INTO t DEFAULT VALUES", omitted);
    database.exec("DELETE FROM t");
    probe("INSERT INTO t (value) VALUES (NULL)", explicitNull);
    database.exec("DELETE FROM t; INSERT INTO t (value) VALUES (10)");
    probe("UPDATE t SET value = NULL", explicitNull);
  });
}

for (const [declaration, expression, mode, storage] of [
  ["TEXT", "CURRENT_TIMESTAMP", "", "text"],
  ["TEXT", "(CURRENT_TIME)", " STRICT", "text"],
  ["ANY", "CURRENT_DATE", " STRICT", "text"],
  ["INTEGER", "'draft'", "", "text"],
  ["TEXT", "'it''s ready'", " STRICT", "text"],
  ["BLOB", "X'0102'", " STRICT", "blob"],
  ["INT", "+9_223_372_036_854_775_807", " STRICT", "integer"],
  ["INT", "-9223372036854775808", " STRICT", "integer"],
  ["REAL", "4", " STRICT", "real"],
  ["TEXT", "7", " STRICT", "text"],
] as const) {
  test(`omission and NULL replacement with ${declaration} DEFAULT ${expression}${mode}`, () => {
    const sql = `CREATE TABLE t (value ${declaration} NOT NULL ON CONFLICT REPLACE DEFAULT ${expression})${mode}`;
    const [column] = resolve(sql);
    assert.deepEqual(column!.default, known("expression"));
    assert.deepEqual(column!.insert.omission, known("allowed"));
    assert.deepEqual(column!.insert.explicitNull, known("generates-value"));
    assert.deepEqual(column!.update.explicitNull, known("generates-value"));
    using database = new DatabaseSync(":memory:");
    database.exec(sql);
    const read = database.prepare("SELECT typeof(value) AS storage FROM t");
    for (const statement of [
      "INSERT INTO t DEFAULT VALUES",
      "DELETE FROM t; INSERT INTO t VALUES (NULL)",
      "UPDATE t SET value = NULL",
    ]) {
      database.exec(statement);
      assert.equal(read.get()!.storage, storage);
    }
  });
}

test("a usable timestamp default allows omission independently of explicit NULL", () => {
  const sql =
    "CREATE TABLE t (created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, seen_at TEXT DEFAULT CURRENT_TIMESTAMP) STRICT";
  const [created, seen] = resolve(sql);
  assert.deepEqual(created!.insert.omission, known("allowed"));
  assert.deepEqual(created!.insert.explicitNull, known("rejected"));
  assert.deepEqual(seen!.insert.omission, known("allowed"));
  assert.deepEqual(seen!.insert.explicitNull, known("accepted"));
  using database = new DatabaseSync(":memory:");
  database.exec(sql);
  database.exec("INSERT INTO t (seen_at) VALUES (NULL)");
  assert.equal(
    database.prepare("SELECT typeof(created_at) AS storage FROM t WHERE seen_at IS NULL").get()!
      .storage,
    "text",
  );
  assert.throws(() => database.exec("INSERT INTO t (created_at) VALUES (NULL)"), /NOT NULL/);
});

for (const declaration of [
  "INT DEFAULT CURRENT_DATE",
  "INT DEFAULT 9223372036854775808",
  "TEXT DEFAULT X'01'",
]) {
  test(`incompatible STRICT default remains conditional for ${declaration}`, () => {
    const sql = `CREATE TABLE t (value ${declaration}) STRICT`;
    const [value] = resolve(sql);
    assert.equal(value!.insert.omission.status, "conditional");
    using database = new DatabaseSync(":memory:");
    database.exec(sql);
    assert.throws(() => database.exec("INSERT INTO t DEFAULT VALUES"), /cannot store/);
  });
}

test("omission can fail STRICT type enforcement even on a nullable column", () => {
  const sql = "CREATE TABLE t (value INT DEFAULT ('word')) STRICT";
  const [value] = resolve(sql);
  assert.equal(value!.insert.omission.status, "conditional");
  assert.deepEqual(value!.insert.explicitNull, known("accepted"));
  using database = new DatabaseSync(":memory:");
  database.exec(sql);
  assert.throws(() => database.exec("INSERT INTO t DEFAULT VALUES"), /cannot store TEXT/);
  database.exec("INSERT INTO t VALUES (NULL)");
  assert.equal(database.prepare("SELECT value FROM t").get()!.value, null);
});

for (const [clause, storage, nullable] of [
  ["AS (base + 1)", "virtual", true],
  ["GENERATED ALWAYS AS (base + 1) VIRTUAL NOT NULL", "virtual", false],
  ["AS (base + 1) STORED", "stored", true],
] as const) {
  const sql = `CREATE TABLE t (base INT, value INT ${clause})`;
  test(sql, () => {
    const [, value] = resolve(sql);
    const explicit: SemanticColumn["update"] = {
      allowed: known(false),
      explicitNull: known("rejected"),
    };
    assert.deepEqual(value!.computed, known({ storage: known(storage) }));
    assert.deepEqual(value!.default, known("none"));
    assert.deepEqual(value!.identityGeneration, known("none"));
    assert.deepEqual(value!.readNullable, known(nullable));
    assert.deepEqual(value!.insert, { ...explicit, omission: known("allowed") });
    assert.deepEqual(value!.update, explicit);

    using database = new DatabaseSync(":memory:");
    database.exec(`${sql}; INSERT INTO t (base) VALUES (2)`);
    const select = database.prepare("SELECT value FROM t");
    assert.equal(select.get()!.value, 3);
    database.exec("UPDATE t SET base = 10");
    assert.equal(select.get()!.value, 11);
    for (const input of ["3", "NULL"]) {
      assert.throws(
        () => database.exec(`INSERT INTO t (base, value) VALUES (2, ${input})`),
        /generated column/,
      );
      assert.throws(() => database.exec(`UPDATE t SET value = ${input}`), /generated column/);
    }
    if (nullable) {
      database.exec("UPDATE t SET base = NULL");
      assert.equal(select.get()!.value, null);
    } else {
      assert.throws(() => database.exec("UPDATE t SET base = NULL"), /NOT NULL/);
    }
  });
}
