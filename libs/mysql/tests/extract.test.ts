// `restoreDefinitions` turns a canonical model and the catalog texts into a model that can be
// written: exact identity, refusals by unit and untouched inputs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { foreignKeyNeedsIndex, restoreDefinitions } from "../src/extract.ts";
import type { ExtractDefinitions } from "../src/extract.ts";
import {
  canonicalDatabaseSchema,
  expression,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";
import { schemaParts } from "../src/schema-parts.ts";

const schemaDocument = document(schema, trivia);
const expressionDocument = document(expression, trivia);

const defaults = {
  connection: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const canonicalOf = (model: DatabaseSchema): DatabaseSchema =>
  Effect.runSync(canonicalDatabaseSchema(model, defaults));

const reducedOf = (sql: string): DatabaseSchema => canonicalOf(modelOf(sql));

const restore = (model: DatabaseSchema, definitions: ExtractDefinitions) =>
  Effect.runSync(restoreDefinitions(model, definitions));

const sqlOf = (model: DatabaseSchema): string =>
  Effect.runSync(schemaDocument.encode(Effect.runSync(fromDatabaseSchema(model))));

const astOf = (text: string) => Effect.runSync(expressionDocument.decode(text));

const summary = (result: ReturnType<typeof restore>) =>
  result.refusals.map((item) => [item.kind, item.name, item.detail, item.unit]);

const t = { name: "t" };

test("checks, generated columns and defaults are restored and read back", () => {
  const reduced = reducedOf(`
    CREATE TABLE t (
      a INT DEFAULT (1 + 1),
      b INT AS (a * 2) VIRTUAL,
      c INT AS (a + 1) STORED,
      d TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      e INT CHECK (e > 0),
      s VARCHAR(4) DEFAULT ('NULL'),
      CONSTRAINT a_small CHECK (a < 10)
    )`);
  const definitions: ExtractDefinitions = {
    checks: [
      { name: "t_chk_1", table: t, text: "e > 0" },
      { name: "a_small", table: t, text: "a < 10" },
    ],
    columns: [
      { column: "a", table: t, text: "1 + 1" },
      { column: "b", table: t, text: "a * 2" },
      { column: "c", table: t, text: "a + 1" },
      { column: "d", table: t, text: "current_timestamp(3)" },
      { column: "s", table: t, text: "'NULL'" },
    ],
  };
  const snapshot = JSON.stringify([reduced, definitions]);
  const restored = restore(reduced, definitions);
  assert.deepEqual(restored.refusals, []);
  const [a, b, c, d, , s] = restored.model.tables[0]!.columns;
  assert.deepEqual(a!.constraints, [
    { kind: "Default", properties: { expression: astOf("1 + 1") } },
  ]);
  assert.deepEqual(b!.constraints, [
    { kind: "Generated", properties: { expression: astOf("a * 2"), storage: "VIRTUAL" } },
  ]);
  assert.deepEqual(c!.constraints, [
    { kind: "Generated", properties: { expression: astOf("a + 1"), storage: "STORED" } },
  ]);
  assert.deepEqual(d!.constraints, [
    { kind: "Default", properties: { now: 3 } },
    { kind: "OnUpdate", properties: { now: 3 } },
  ]);
  assert.deepEqual(s!.constraints, [
    { kind: "Default", properties: { expression: astOf("'NULL'") } },
  ]);
  const sql = sqlOf(restored.model);
  assert.ok(sql.includes("CONSTRAINT a_small CHECK (a < 10)"), sql);
  assert.ok(sql.includes("DEFAULT (1 + 1)"), sql);
  assert.deepEqual(reducedOf(sql), reduced);
  assert.deepEqual(restore(restored.model, definitions), restored);
  assert.equal(JSON.stringify([reduced, definitions]), snapshot);
});

test("restored qualified and unqualified tables are written as schema parts", () => {
  for (const [sql, table, path] of [
    ["CREATE TABLE t (a INT DEFAULT (1 + 1))", t, ["2-tables", "conn", "t"]],
    [
      "CREATE DATABASE app; CREATE TABLE app.t (a INT DEFAULT (1 + 1))",
      { name: "t", schema: "app" },
      ["2-tables", "app", "t"],
    ],
  ] as const) {
    const reduced = reducedOf(sql);
    const restored = restore(reduced, { columns: [{ column: "a", table, text: "1 + 1" }] });
    const parts = Effect.runSync(schemaParts(restored.model, { connectionDatabase: "conn" }));
    assert.deepEqual(parts.at(-1)!.path, path);
    assert.deepEqual(reducedOf(parts.map((item) => item.sql).join("\n")), reduced);
  }
});

const matrix = `
  CREATE DATABASE app;
  CREATE TABLE app.bad (a INT DEFAULT (1 + 1), b INT AS (a * 2) STORED, CONSTRAINT bad_positive CHECK (a > 0));
  CREATE TABLE app.good (a INT, b INT, FOREIGN KEY (b) REFERENCES app.bad(a))`;

const bad = { name: "bad", schema: "app" };

test("a table without definitions is refused, checks first, then columns in order", () => {
  const reduced = reducedOf(matrix);
  const result = restore(reduced, {});
  assert.deepEqual(summary(result), [
    ["check constraint", "app.bad.bad_positive", "no definition was read", undefined],
    ["column default", "app.bad.a", "no definition was read", undefined],
    ["generated column expression", "app.bad.b", "no definition was read", undefined],
  ]);
  assert.ok(result.refusals.every((item) => !("unit" in item)));
  const good = reduced.tables.find((table) => table.name === "good")!;
  const [foreignKey] = good.constraints;
  const { onDelete: _onDelete, onUpdate: _onUpdate, ...properties } = foreignKey!.properties;
  assert.deepEqual(result.model, {
    ...reduced,
    tables: [{ ...good, constraints: [{ ...foreignKey!, properties }] }],
  });
});

test("identity is exact: names are not folded and unknown objects are ignored", () => {
  const reduced = reducedOf(matrix);
  const result = restore(reduced, {
    checks: [
      { name: "Bad_positive", table: bad, text: "a > 0" },
      { name: "ghost", table: bad, text: "a <" },
    ],
    columns: [
      { column: "A", table: bad, text: "1 + 1" },
      { column: "a", table: { name: "bad" }, text: "1 + 1" },
      { column: "a", table: { name: "BAD", schema: "app" }, text: "1 + 1" },
      { column: "b", table: { name: "bad", schema: "APP" }, text: "a * 2" },
      { column: "a", table: { name: "good", schema: "app" }, text: "1 +" },
    ],
  });
  assert.deepEqual(
    result.refusals.map((item) => [item.name, item.detail]),
    [
      ["app.bad.bad_positive", "no definition was read"],
      ["app.bad.a", "no definition was read"],
      ["app.bad.b", "no definition was read"],
    ],
  );
  assert.deepEqual(
    result.model.tables.map((table) => table.name),
    ["good"],
  );
});

test("a text that is not one complete expression refuses its table", () => {
  const reduced = reducedOf(matrix);
  for (const text of [
    "",
    "a <",
    "a * 2 extra",
    "_utf8mb4'a' = 'a'",
    "CHECK (a < 10)",
    "DEFAULT (1 + 1)",
  ]) {
    const result = restore(reduced, {
      checks: [{ name: "bad_positive", table: bad, text, unit: "U" }],
      columns: [
        { column: "a", table: bad, text: "1 + 1" },
        { column: "b", table: bad, text: "a * 2" },
      ],
    });
    assert.equal(result.refusals.length, 1, text);
    assert.equal(result.refusals[0]!.name, "app.bad.bad_positive", text);
    assert.equal(result.refusals[0]!.unit, "U", text);
    assert.match(result.refusals[0]!.detail, /^definition text is not one complete expression: /);
    assert.deepEqual(
      result.model.tables.map((table) => table.name),
      ["good"],
    );
  }
});

test("the last of two texts for one object wins", () => {
  const reduced = reducedOf("CREATE TABLE t (a INT DEFAULT (1 + 1))");
  const restored = restore(reduced, {
    columns: [
      { column: "a", table: t, text: "1 +" },
      { column: "a", table: t, text: "2 + 2" },
    ],
  });
  assert.deepEqual(restored.refusals, []);
  assert.deepEqual(restored.model.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: astOf("2 + 2") } },
  ]);
});

test("a NOW default accepts synonyms of the same precision only", () => {
  const reduced = reducedOf("CREATE TABLE t (a TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3))");
  const read = (text: string) =>
    restore(reduced, { columns: [{ column: "a", table: t, text, unit: "U" }] });
  for (const text of ["CURRENT_TIMESTAMP(3)", "now(3)", "LOCALTIME(3)", "localtimestamp(3)"]) {
    assert.deepEqual(read(text).refusals, [], text);
  }
  for (const [text, detail] of [
    ["CURRENT_TIMESTAMP(2)", /^default precision 2 does not match modeled precision 3$/],
    ["CURRENT_TIMESTAMP", /^default precision 0 does not match modeled precision 3$/],
    ["1", /^default text is not a NOW default$/],
    ["(1 + 1)", /^default text is not a NOW default$/],
    ["NULL", /^default text is not a NOW default$/],
    ["NOW", /^definition text is not one complete DEFAULT operand: /],
    ["CURRENT_TIMESTAMP(7)", /^definition text is not one complete DEFAULT operand: /],
    [
      "CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP",
      /^definition text is not one complete DEFAULT operand: /,
    ],
  ] as const) {
    const result = read(text);
    assert.deepEqual(result.model.tables, [], text);
    assert.match(result.refusals[0]!.detail, detail, text);
    assert.equal(result.refusals[0]!.unit, "U", text);
  }
});

test("NULL default expressions are refused", () => {
  const reduced = reducedOf("CREATE TABLE t (a INT DEFAULT (1 + 1))");
  for (const text of ["NULL", "null", "(NULL)"]) {
    const result = restore(reduced, { columns: [{ column: "a", table: t, text }] });
    assert.deepEqual(
      summary(result),
      [
        [
          "column default",
          "t.a",
          "null default expression restoration is not supported",
          undefined,
        ],
      ],
      text,
    );
  }
});

const names = (result: ReturnType<typeof restore>) => ({
  tables: result.model.tables.map((table) => table.name),
  views: (result.model.views ?? []).map((view) => view.name),
});

/** The catalog model of `a <type> DEFAULT …`, which holds `{ literal: null }`. */
const literalDefault = (type: string, value: string) =>
  reducedOf(`CREATE TABLE t (a ${type} DEFAULT ${value})`);

test("literal defaults are restored by the column's type", () => {
  for (const [type, value, text, literal] of [
    ["INT", "-5", "-5", { _tag: "NumericLiteral", value: "-5" }],
    ["DECIMAL(10,3)", "2.5", "2.500", { _tag: "NumericLiteral", value: "2.500" }],
    ["DOUBLE", "1e20", "1e20", { _tag: "NumericLiteral", value: "1e20" }],
    ["BOOLEAN", "TRUE", "1", { _tag: "NumericLiteral", value: "1" }],
    ["YEAR", "0", "0000", { _tag: "NumericLiteral", value: "0000" }],
    ["CHAR(4)", "'ab'", "ab", { _tag: "StringLiteral", value: "ab" }],
    ["VARCHAR(20)", "'x'", "it's \\ 1", { _tag: "StringLiteral", value: "it's \\ 1" }],
    ["VARCHAR(4)", "''", "", { _tag: "StringLiteral", value: "" }],
    ["ENUM('a','b')", "'b'", "b", { _tag: "StringLiteral", value: "b" }],
    ["SET('a','b')", "'a,b'", "a,b", { _tag: "StringLiteral", value: "a,b" }],
    ["DATE", "'2020-01-02'", "2020-01-02", { _tag: "StringLiteral", value: "2020-01-02" }],
    ["TIME(3)", "'1:2:3'", "01:02:03.000", { _tag: "StringLiteral", value: "01:02:03.000" }],
    [
      "DATETIME",
      "'2020-01-02 03:04:05'",
      "2020-01-02 03:04:05",
      { _tag: "StringLiteral", value: "2020-01-02 03:04:05" },
    ],
  ] as const) {
    const result = restore(literalDefault(type, value), {
      columns: [{ column: "a", table: t, text }],
    });
    assert.deepEqual(result.refusals, [], type);
    assert.deepEqual(
      result.model.tables[0]!.columns[0]!.constraints,
      [{ kind: "Default", properties: { literal } }],
      type,
    );
    sqlOf(result.model);
  }
});

test("literal defaults the catalog cannot state exactly are refused", () => {
  const binary =
    "the catalog writes a binary default in hexadecimal, which the grammar does not read yet";
  for (const [type, value, text, detail] of [
    ["BINARY(3)", "'ab'", "0x6162", binary],
    ["VARBINARY(3)", "'ab'", "0x6162", binary],
    [
      "TIMESTAMP",
      "'2020-01-02 03:04:05'",
      "2020-01-02 03:04:05",
      "a literal TIMESTAMP default is read in the session's time_zone",
    ],
    ["INT", "1", "abc", "default text is not a signed number"],
    ["INT", "1", "'1'", "default text is not a signed number"],
    [
      "VARCHAR(4)",
      "'a'",
      "?",
      'the default holds "?", which may stand for a character outside the Basic Multilingual Plane',
    ],
  ] as const) {
    const result = restore(literalDefault(type, value), {
      columns: [{ column: "a", table: t, text, unit: "U" }],
    });
    assert.deepEqual(summary(result), [["column default", "t.a", detail, "U"]], text);
    assert.deepEqual(result.model.tables, []);
  }
});

test('a "?" in an enum or set member or in a string literal is refused', () => {
  const lost = 'holds "?", which may stand for a character outside the Basic Multilingual Plane';
  const members = restore(reducedOf("CREATE TABLE t (a ENUM('a','?'), b SET('x?'))"), {});
  assert.deepEqual(summary(members), [
    ["column type", "t.a", `a member of the enum ${lost}`, undefined],
    ["column type", "t.b", `a member of the set ${lost}`, undefined],
  ]);
  assert.deepEqual(members.model.tables, []);

  const check = restore(reducedOf("CREATE TABLE t (a INT CHECK (a > 0))"), {
    checks: [{ name: "t_chk_1", table: t, text: "a <> '?'" }],
  });
  assert.deepEqual(summary(check), [
    ["check constraint", "t.t_chk_1", `a string literal ${lost}`, undefined],
  ]);

  const view = restore(reducedOf("CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM t"), {
    views: [{ text: "select 'a?' AS `x` from t", view: { name: "v" } }],
  });
  assert.deepEqual(summary(view), [
    ["view definition", "v", `a string literal ${lost}`, undefined],
  ]);
});

const indexed = `
  CREATE TABLE t (a INT, b INT, INDEX f ((a + 1), b DESC), INDEX g (b))`;

test("functional index parts are restored by position", () => {
  const result = restore(reducedOf(indexed), {
    indexes: [{ name: "f", position: 1, table: t, text: "(`a` + 1)" }],
  });
  assert.deepEqual(result.refusals, []);
  assert.deepEqual(result.model.tables[0]!.indexes![0]!.terms, [
    { expression: astOf("a + 1") },
    { column: "b", order: "DESC" },
  ]);
  assert.deepEqual(reducedOf(sqlOf(result.model)), reducedOf(indexed));
});

test("a refused functional index is dropped alone", () => {
  for (const [definitions, detail, unit] of [
    [{}, /^no definition was read$/, undefined],
    [
      {
        indexes: [{ name: "f", position: 1, table: t, text: "_utf8mb4\\'a\\'", unit: "U" }],
      },
      /^definition text is not one complete expression: /,
      "U",
    ],
    [{ indexes: [{ name: "f", position: 2, table: t, text: "a" }] }, /^no definition/, undefined],
  ] as const) {
    const result = restore(reducedOf(indexed), definitions);
    assert.equal(result.refusals.length, 1);
    const [item] = result.refusals;
    assert.deepEqual([item!.kind, item!.name, item!.unit], ["index expression", "t.f", unit]);
    assert.match(item!.detail, detail);
    assert.deepEqual(
      result.model.tables[0]!.indexes!.map((index) => index.name),
      ["g"],
    );
  }
});

const index = (name: string, unique: boolean, ...columns: string[]) => ({
  key: name,
  name,
  terms: columns.map((column) => ({ column })),
  unique,
  where: null,
});

test("a refused index takes its table when a foreign key needs it", () => {
  const model = reducedOf(`
    CREATE TABLE p (a INT, b INT, UNIQUE KEY u (a));
    CREATE TABLE c (x INT, KEY k (x), FOREIGN KEY (x) REFERENCES p (a));
    CREATE TABLE free (x INT, KEY k (x))`);
  const [c, free, p] = model.tables;
  // The table's own foreign key is left without an index.
  assert.equal(foreignKeyNeedsIndex(c!, c!.indexes!, model.tables), true);
  // A foreign key of another table references exactly the dropped unique index.
  assert.equal(foreignKeyNeedsIndex(p!, p!.indexes!, model.tables), true);
  assert.equal(foreignKeyNeedsIndex(p!, [index("u2", false, "a")], model.tables), false);
  assert.equal(foreignKeyNeedsIndex(p!, [index("u2", true, "a", "b")], model.tables), false);
  // No foreign key needs it.
  assert.equal(foreignKeyNeedsIndex(free!, free!.indexes!, model.tables), false);
});

test("an unreadable functional index part takes its table when a foreign key needs the index", () => {
  const model = reducedOf(`
    CREATE TABLE p (a INT PRIMARY KEY);
    CREATE TABLE c (x INT, INDEX f (x, (x + 1)), FOREIGN KEY (x) REFERENCES p (a));
    CREATE TABLE d (x INT, INDEX f (x, (x + 1)))`);
  const result = restore(model, {});
  assert.deepEqual(names(result).tables, ["d", "p"]);
  assert.deepEqual(
    result.refusals.map((item) => [item.name, item.detail]),
    [
      ["c.f", "no definition was read; a foreign key needs the index, so its table is left out"],
      ["d.f", "no definition was read"],
    ],
  );
  assert.equal(result.model.tables[0]!.indexes, undefined);
});

test("view queries are restored without the connection database's qualifier", () => {
  const reduced = reducedOf(`
    CREATE DATABASE conn2;
    CREATE TABLE conn2.u (a INT);
    CREATE TABLE t (a INT);
    CREATE VIEW v AS SELECT a FROM t;
    CREATE VIEW conn2.w AS SELECT a FROM conn2.u`);
  const definitions: ExtractDefinitions = {
    views: [
      {
        statement: "CREATE VIEW `v` AS select `t`.`a` AS `a`,'conn' AS `conn` from `t`",
        text: "select `conn`.`t`.`a` AS `a`,'conn' AS `conn` from `conn`.`t` where (`conn`.`t`.`a` > 0) union select `conn2`.`u`.`a` AS `a`,'x' AS `conn` from `conn2`.`u`",
        view: { name: "v" },
      },
      {
        statement: "CREATE VIEW `conn2`.`w` AS select `conn2`.`u`.`a` AS `a` from `conn2`.`u`",
        text: "select `conn2`.`u`.`a` AS `a` from `conn2`.`u`",
        view: { name: "w", schema: "conn2" },
      },
    ],
  };
  const result = Effect.runSync(
    restoreDefinitions(reduced, definitions, { connectionDatabase: "conn" }),
  );
  assert.deepEqual(result.refusals, []);
  const sql = sqlOf(result.model);
  assert.ok(!/conn\.|`conn`\./.test(sql), sql);
  assert.ok(sql.includes("FROM conn2.u"), sql);
  assert.ok(sql.includes("'conn'"), sql);
  // Without the option the text is kept as written.
  assert.ok(JSON.stringify(restore(reduced, definitions).model.views).includes('"conn"'));
});

test("a view whose query is missing or unreadable is dropped", () => {
  const reduced = reducedOf("CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM t");
  for (const text of [
    "select 1 from (`conn`.`t` join `conn`.`t` `u` on((1 = 1)))",
    "select _utf8mb4'a' AS `a`",
  ]) {
    const result = restore(reduced, { views: [{ text, unit: "U", view: { name: "v" } }] });
    assert.deepEqual(
      result.refusals.map((item) => [item.kind, item.name, item.unit]),
      [["view definition", "v", "U"]],
      text,
    );
    assert.match(result.refusals[0]!.detail, /^definition text is not one complete query: /);
    assert.equal(result.model.views, undefined);
  }
  assert.equal(restore(reduced, {}).refusals[0]!.detail, "no definition was read");
});

test("a view literal is refused when its statement holds an introducer or is missing", () => {
  const reduced = reducedOf("CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM t");
  const restoreStatement = (statement?: string) =>
    restore(reduced, {
      views: [
        {
          text: "select 'z' AS `a`",
          view: { name: "v" },
          ...(statement === undefined ? {} : { statement }),
        },
      ],
    });
  const written = (body: string) => `CREATE ALGORITHM=UNDEFINED VIEW \`v\` AS select ${body}`;

  for (const [body, introducer] of [
    ["_latin1'z' AS `a`", "_latin1"],
    ["_binary'z' AS `a`", "_binary"],
    ["_latin1 X'7A' AS `a`", "_latin1"],
    ["_utf8mb4 0x7A AS `a`", "_utf8mb4"],
    ["'\\\\' AS `b`,_latin1 b'01' AS `a`", "_latin1"],
  ] as const) {
    const result = restoreStatement(written(body));
    assert.deepEqual(
      summary(result),
      [
        [
          "view definition",
          "v",
          `SHOW CREATE VIEW writes the charset introducer ${introducer}, which the grammar does not read yet`,
          undefined,
        ],
      ],
      body,
    );
    assert.equal(result.model.views, undefined);
  }

  for (const body of [
    "'z' AS `a`",
    "'it\\'s _latin1\\'x\\'' AS `a`",
    "'a'' _latin1''x' AS `a`",
    "'z' AS `_latin1'q'`",
    "'z' AS `a``_latin1'q`",
    "a_latin1 AS `a`,'z' AS `b`",
  ]) {
    assert.deepEqual(restoreStatement(written(body)).refusals, [], body);
  }

  assert.equal(
    restoreStatement().refusals[0]!.detail,
    "the charset introducers of its string literals cannot be checked without its SHOW CREATE VIEW statement",
  );
});

test("the primary key and referential actions take their declared form", () => {
  const reduced = reducedOf(`
    CREATE TABLE p (a INT PRIMARY KEY);
    CREATE TABLE c (x INT, y INT, PRIMARY KEY (y), CONSTRAINT a_fk FOREIGN KEY (x) REFERENCES p (a) ON DELETE CASCADE)`);
  const [c, p] = restore(reduced, {}).model.tables;
  assert.deepEqual(
    c!.constraints.map((item) => [item.kind, Object.keys(item.properties).sort()]),
    [
      ["PrimaryKey", ["parts"]],
      ["ForeignKey", ["columns", "name", "onDelete", "referencedColumns", "table"]],
    ],
  );
  assert.equal(c!.constraints[1]!.properties["onDelete"], "CASCADE");
  assert.deepEqual(Object.keys(p!.constraints[0]!.properties), ["parts"]);
  assert.deepEqual(
    c!.indexes!.map((item) => item.name),
    ["a_fk"],
  );
});

test("a charset pair outside MySQL's table is refused", () => {
  const reduced = reducedOf("CREATE DATABASE app; CREATE TABLE t (a VARCHAR(4))");
  const odd = { "mysql:charset": "sjis", "mysql:collation": "sjis_japanese_ci" };
  const [table] = reduced.tables;
  const model: DatabaseSchema = {
    namespaces: [{ ...reduced.namespaces![0]!, options: odd }],
    tables: [
      {
        ...table!,
        columns: [
          {
            ...table!.columns[0]!,
            dataType: { charset: "sjis", collation: "sjis_bin", length: 4, name: "varchar" },
          },
        ],
        options: odd,
      },
    ],
  };
  const result = restore(model, {});
  const pair = "character set sjis with collation sjis_japanese_ci is not supported";
  assert.deepEqual(summary(result), [
    ["character set", "app", pair, undefined],
    ["character set", "t", pair, undefined],
    [
      "character set",
      "t.a",
      "character set sjis with collation sjis_bin is not supported",
      undefined,
    ],
  ]);
  assert.deepEqual(result.model, { namespaces: [], tables: [] });
});
