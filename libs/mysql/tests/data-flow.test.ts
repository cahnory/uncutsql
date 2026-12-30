import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { checkDataFlows, classifyFlows } from "@uncutsql/core";
import type { DatabaseSchema, StatementFlow } from "@uncutsql/core";

import { combineDocuments } from "../src/documents.ts";
import { dialect, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (source: string) => run(document(schema, trivia).decode(source));
const flowsOf = (source: string, externals?: DatabaseSchema["externals"]) =>
  run(dialect.toDataFlow!(parse(source), externals && { externals }));

const table = (name: string) => ({ name });
const column = (name: string, of = "t") => ({ column: name, table: table(of) });

/** The steps of the last statement of `source`. */
const steps = (source: string) => {
  const flow = flowsOf(source).at(-1)!;
  assert.equal(flow._tag, "StructureFlow", source);
  return flow._tag === "StructureFlow" ? flow.steps : [];
};

const literal = (value: unknown) => ({ _tag: "Literal", value });
const now = { _tag: "Call", args: [], function: "now", mayError: false, volatile: true };
const identity = { _tag: "Call", args: [], function: "identity", mayError: false, volatile: true };
const opaque = (...reads: unknown[]) => ({ _tag: "Opaque", reads });

test("mysql: CREATE TABLE gives the default content and generation mark of each column", () => {
  const [created, skipped] = flowsOf(`
    CREATE TABLE t (
      id INT AUTO_INCREMENT PRIMARY KEY, a INT, b INT DEFAULT 1, c INT DEFAULT -2,
      d VARCHAR(5) DEFAULT 'x', e INT DEFAULT NULL, f DATETIME DEFAULT CURRENT_TIMESTAMP,
      g INT DEFAULT (a + 1), h INT AS (a + b) STORED
    );
    CREATE TABLE IF NOT EXISTS t (
      id INT AUTO_INCREMENT PRIMARY KEY, a INT, b INT DEFAULT 1, c INT DEFAULT -2,
      d VARCHAR(5) DEFAULT 'x', e INT DEFAULT NULL, f DATETIME DEFAULT CURRENT_TIMESTAMP,
      g INT DEFAULT (a + 1), h INT AS (a + b) STORED
    );`);
  assert.deepEqual(created, {
    _tag: "StructureFlow",
    statement: 0,
    steps: [
      {
        _tag: "TableCreated",
        columns: [
          { column: "id", content: identity },
          { column: "a", content: { _tag: "Null" } },
          { column: "b", content: literal(1) },
          { column: "c", content: literal(-2) },
          { column: "d", content: literal("x") },
          { column: "e", content: { _tag: "Null" } },
          { column: "f", content: now },
          { column: "g", content: opaque(column("a")) },
          {
            column: "h",
            content: opaque(column("a"), column("b")),
            generated: { reads: ["a", "b"] },
          },
        ],
        table: table("t"),
      },
    ],
  });
  assert.deepEqual(skipped, { _tag: "StructureFlow", statement: 1, steps: [] });
});

test("mysql: table and database drops and renames", () => {
  const dropped = (name: string, database?: string) => ({
    _tag: "TableDropped",
    table: database ? { name, schema: database } : table(name),
  });
  assert.deepEqual(steps("CREATE TABLE a (x INT); CREATE TABLE b (x INT); DROP TABLE a, b;"), [
    dropped("a"),
    dropped("b"),
  ]);
  assert.deepEqual(
    steps(`CREATE DATABASE d; CREATE TABLE d.a (x INT); CREATE TABLE o (x INT);
      CREATE TABLE d.b (x INT); DROP DATABASE d;`),
    [dropped("a", "d"), dropped("b", "d")],
  );
  const renamed = (from: string, to: string) => ({
    _tag: "TableRenamed",
    from: table(from),
    to: table(to),
  });
  assert.deepEqual(
    steps("CREATE TABLE a (x INT); CREATE TABLE b (y INT); RENAME TABLE a TO c, b TO a, c TO b;"),
    [renamed("a", "c"), renamed("b", "a"), renamed("c", "b")],
  );
});

test("mysql: ALTER TABLE adds, drops and renames columns, also under swapped names", () => {
  const base = "CREATE TABLE t (a INT, b INT, c INT);";
  assert.deepEqual(steps(`${base} ALTER TABLE t ADD COLUMN d INT DEFAULT 3, DROP COLUMN c;`), [
    { _tag: "ColumnDropped", column: "c", table: table("t") },
    { _tag: "ColumnAdded", column: "d", content: literal(3), table: table("t") },
  ]);
  const renamed = (from: string, to: string) => ({
    _tag: "ColumnRenamed",
    from,
    table: table("t"),
    to,
  });
  assert.deepEqual(steps(`${base} ALTER TABLE t RENAME COLUMN a TO b, RENAME COLUMN b TO c2;`), [
    renamed("b", "c2"),
    renamed("a", "b"),
  ]);
  assert.deepEqual(steps(`${base} ALTER TABLE t RENAME COLUMN a TO b, RENAME COLUMN b TO a;`), [
    renamed("a", "a\0"),
    renamed("b", "a"),
    renamed("a\0", "b"),
  ]);
});

test("mysql: an added NOT NULL column without default holds the implicit default", () => {
  const added = (definition: string) => {
    const [step] = steps(`CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN ${definition};`);
    return step?._tag === "ColumnAdded" ? step.content : undefined;
  };
  for (const [type, content] of [
    ["INT", literal(0)],
    ["DECIMAL(5, 2)", literal(0)],
    ["DOUBLE", literal(0)],
    ["BOOLEAN", literal(0)],
    ["CHAR(3)", literal("")],
    ["VARCHAR(3)", literal("")],
    ["TEXT", literal("")],
    ["ENUM('one', 'two')", literal("one")],
    ["DATE", opaque()],
    ["JSON", opaque()],
    ["VARBINARY(3)", opaque()],
    ["YEAR", opaque()],
  ] as const) {
    assert.deepEqual(added(`n ${type} NOT NULL`), content, type);
  }
  assert.deepEqual(added("n INT"), { _tag: "Null" });
  assert.deepEqual(added("n INT NOT NULL DEFAULT 3"), literal(3));
  assert.deepEqual(added("n INT NOT NULL AUTO_INCREMENT UNIQUE"), identity);
  const [created] = steps("CREATE TABLE t (a INT NOT NULL);");
  assert.deepEqual(created?._tag === "TableCreated" && created.columns, [
    { column: "a", content: { _tag: "Null" } },
  ]);
});

test("mysql: MODIFY and CHANGE convert a column whose data type changes", () => {
  const base = "CREATE TABLE t (a INT, b VARCHAR(10), c BOOLEAN);";
  const read = (name: string) => ({ _tag: "Column", ...column(name) });
  const converted = (name: string, value: unknown, classification?: string) => ({
    _tag: "ColumnConverted",
    ...(classification ? { classification } : {}),
    column: name,
    table: table("t"),
    value,
  });
  assert.deepEqual(steps(`${base} ALTER TABLE t CHANGE COLUMN a d BIGINT;`), [
    { _tag: "ColumnRenamed", from: "a", table: table("t"), to: "d" },
    converted(
      "d",
      {
        _tag: "Convert",
        failure: "garbage",
        from: "INT",
        kind: "implicit",
        mayError: true,
        to: "BIGINT",
        value: read("d"),
      },
      "lossless",
    ),
  ]);
  assert.deepEqual(
    steps(`${base} ALTER TABLE t MODIFY COLUMN b VARCHAR(10) CHARACTER SET latin1;`),
    [
      converted(
        "b",
        {
          _tag: "Convert",
          failure: "garbage",
          from: "VARCHAR(10)",
          kind: "implicit",
          mayError: true,
          to: "VARCHAR(10) CHARACTER SET latin1 COLLATE latin1_swedish_ci",
          value: read("b"),
        },
        "may_fail",
      ),
    ],
  );
  assert.deepEqual(steps(`${base} ALTER TABLE t MODIFY COLUMN c TINYINT;`), [
    converted("c", read("c"), "lossless"),
  ]);
  assert.deepEqual(steps(`${base} ALTER TABLE t MODIFY COLUMN a INT NOT NULL FIRST;`), []);
});

test("mysql: generated columns are recomputed and materialized", () => {
  const base = "CREATE TABLE t (a INT, b INT AS (a + 1) STORED);";
  assert.deepEqual(steps(`${base} ALTER TABLE t MODIFY COLUMN b INT AS (a + 2) STORED;`), [
    { _tag: "ColumnRecomputed", column: "b", reads: ["a"], table: table("t") },
  ]);
  assert.deepEqual(steps(`${base} ALTER TABLE t MODIFY COLUMN b INT;`), [
    { _tag: "ColumnMaterialized", column: "b", table: table("t") },
  ]);
});

test("mysql: structural statements without content effect give one flow without steps", () => {
  const flows = flowsOf(`
    CREATE DATABASE d;
    ALTER DATABASE d CHARACTER SET utf8mb4;
    CREATE TABLE t (a INT);
    CREATE INDEX i ON t (a);
    CREATE VIEW v AS SELECT a FROM t;
    ALTER TABLE t ADD INDEX j (a);
    DECLARE EXTERNAL TABLE e.x (a INT);
    DROP VIEW v;`);
  assert.deepEqual(
    flows.map((flow) => flow.statement),
    [0, 1, 2, 3, 4, 5, 6, 7],
  );
  const build = (index: string) => [{ _tag: "IndexBuild", index, table: table("t") }];
  assert.deepEqual(flows[5], {
    _tag: "StructureFlow",
    costs: build("j"),
    statement: 5,
    steps: [],
    touches: [table("t")],
  });
  assert.deepEqual(flows[3], {
    _tag: "StructureFlow",
    costs: build("i"),
    statement: 3,
    steps: [],
  });
});

test("mysql: the flows of combined documents hold their document", () => {
  const flows = run(
    dialect.toDataFlow!(
      combineDocuments([parse("CREATE TABLE t (a INT);"), parse("DELETE FROM t;")]),
    ),
  );
  assert.deepEqual(
    flows.map(({ document, statement }) => [document, statement]),
    [
      [0, 0],
      [1, 0],
    ],
  );
});

test("mysql: the generated guard forms are plumbing, and dropping them has no step", () => {
  const source = `
    CREATE TABLE t (a INT, b INT);
    ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE);
    ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_2 CHECK (a IS NULL);
    ALTER TABLE t DROP CHECK __uncutsql_guard_1;`;
  const flows = flowsOf(source);
  const guard = (statement: number, column?: string) => ({
    _tag: "DataFlow",
    assignments: [],
    costs: [
      {
        _tag: "Lock",
        blocks: "writes",
        held: "statement",
        mode: "SHARED_NO_WRITE",
        table: table("t"),
      },
      { _tag: "Rewrite", table: table("t") },
      { _tag: "Scan", reason: "guard", table: table("t") },
    ],
    guard: { kind: "drop", table: table("t"), ...(column ? { column } : {}) },
    mayAbort: true,
    reads: column ? [{ column, table: table("t") }] : [],
    rows: { shape: { _tag: "Total" }, sources: [] },
    sideWrites: [],
    statement,
    write: "none",
  });
  assert.deepEqual(flows.slice(1, 3), [guard(1), guard(2, "a")]);
  assert.deepEqual(flows[3], {
    _tag: "StructureFlow",
    statement: 3,
    steps: [],
    touches: [table("t")],
  });
  const model = run(toDatabaseSchema(parse("CREATE TABLE t (a INT, b INT);")));
  assert.deepEqual(
    classifyFlows({ after: model, before: model, decisions: [], flows: flows.slice(1, 3) }).map(
      (item) => item.class,
    ),
    ["plumbing", "plumbing"],
  );
});

test("mysql: an authored check is not a guard", () => {
  for (const check of [
    "CONSTRAINT __uncutsql_guard_1 CHECK (a IS NOT NULL)",
    "CONSTRAINT guard_1 CHECK (FALSE)",
  ]) {
    assert.equal(
      flowsOf(`CREATE TABLE t (a INT); ALTER TABLE t ADD ${check};`).at(-1)!._tag,
      "StructureFlow",
      check,
    );
  }
});

const data = (flows: readonly StatementFlow[]) => flows.filter((flow) => flow._tag === "DataFlow");

/** The data flow of the last statement of `source`. */
const last = (source: string) => {
  const flow = flowsOf(source).at(-1)!;
  assert.equal(flow._tag, "DataFlow", source);
  return flow as Extract<StatementFlow, { readonly _tag: "DataFlow" }>;
};

const values = (source: string) =>
  Object.fromEntries(last(source).assignments.map((item) => [item.column, item.value]));

const read = (name: string) => ({ _tag: "Column", ...column(name) });

/** The value without the domains its literals and conversions state. */
const bare = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (key, item) => (key === "domain" ? undefined : item)));

const columns = `CREATE TABLE t (
  a INT, b INT, s VARCHAR(10), x VARCHAR(10) COLLATE utf8mb4_0900_bin, n BIGINT,
  d DATETIME, u TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP, e ENUM('one', 'two') NOT NULL
);`;

const set = (assignment: string, name: string) =>
  bare(values(`${columns} UPDATE t SET ${assignment};`)[name]);

test("mysql: UPDATE lowers columns, literals, conversions, CASE and functions", () => {
  const convert = (from: string, to: string, value: unknown, more: object = {}) => ({
    _tag: "Convert",
    failure: "garbage",
    from,
    kind: "implicit",
    mayError: true,
    to,
    value,
    ...more,
  });
  const call = (name: string, ...args: unknown[]) => ({
    _tag: "Call",
    args,
    function: name,
    mayError: false,
    volatile: false,
  });
  assert.deepEqual(set("a = b", "a"), read("b"));
  assert.deepEqual(set("a = 5", "a"), literal(5));
  assert.deepEqual(set("a = NULL", "a"), { _tag: "Null" });
  assert.deepEqual(set("a = n", "a"), convert("BIGINT", "INT", read("n"), { failure: "error" }));
  assert.deepEqual(
    set("n = a", "n"),
    convert("INT", "BIGINT", read("a"), { failure: "error", mayError: false }),
  );
  assert.deepEqual(
    set("a = CAST(s AS SIGNED)", "a"),
    convert("BIGINT", "INT", convert("VARCHAR(10)", "BIGINT", read("s"), { kind: "explicit" }), {
      failure: "error",
    }),
  );
  assert.deepEqual(set("s = lower(x)", "s"), call("lower", read("x")));
  assert.deepEqual(set("s = concat(s, '!')", "s"), {
    ...convert("VARCHAR(11)", "VARCHAR(10)", call("concat", read("s"), literal("!"))),
  });
  assert.deepEqual(
    set("s = substr(x, 2, 3)", "s"),
    call("substr", read("x"), literal(2), literal(3)),
  );
  assert.deepEqual(set("a = CASE WHEN b IS NULL THEN 1 ELSE b END", "a"), {
    _tag: "Case",
    branches: [
      {
        // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
        then: literal(1),
        when: { _tag: "IsNull", negated: false, value: read("b") },
      },
    ],
    else: read("b"),
  });
  for (const assignment of [
    "s = s OR x",
    "a = a + 1",
    "a = length(s)",
    "s = substr(x, -2)",
    "s = x COLLATE utf8mb4_0900_bin",
    "s = other(x)",
  ]) {
    const name = assignment[0]!;
    assert.equal((set(assignment, name) as { _tag: string })._tag, "Opaque", assignment);
  }
});

test("mysql: an assignment of a number to a text errs only when its longest text may not fit", () => {
  const tables = "CREATE TABLE t (n INT, d DOUBLE, w VARCHAR(11), s VARCHAR(10), x TEXT);";
  const mayError = (source: string, target: string) =>
    (
      bare(values(`${tables} UPDATE t SET ${target} = ${source};`)[target]) as {
        readonly mayError: boolean;
      }
    ).mayError;
  assert.equal(mayError("n", "w"), false);
  assert.equal(mayError("n", "x"), false);
  assert.equal(mayError("n", "s"), true);
  assert.equal(mayError("d", "x"), true);
  assert.equal(mayError("s", "n"), true);
});

test("mysql: an assignment between text charsets converts only when bytes can grow", () => {
  const tables = `CREATE TABLE t (
    u TINYTEXT, m TINYTEXT CHARACTER SET utf8mb4,
    l TINYTEXT CHARACTER SET latin1, w TEXT CHARACTER SET utf8mb4
  );`;
  const mayError = (source: string, target: string) =>
    (
      bare(values(`${tables} UPDATE t SET ${target} = ${source};`)[target]) as {
        readonly mayError: boolean;
      }
    ).mayError;
  // A column without a declared charset may hold characters that take more bytes in utf8mb4.
  assert.equal(mayError("u", "m"), true);
  // Every latin1 TINYTEXT fits a utf8mb4 TEXT.
  assert.equal(mayError("l", "w"), false);
  assert.equal(mayError("l", "m"), true);
  assert.equal(mayError("u", "w"), false);
});

test("mysql: an assignment between ENUM and SET columns errs only when a label can be lost", () => {
  const tables = `CREATE TABLE t (
    e ENUM('a', 'b'), f ENUM('b', 'a', 'c'), s SET('a', 'b'), r SET('b', 'a'),
    v VARCHAR(3), w VARCHAR(1), l VARCHAR(2)
  );`;
  const mayError = (source: string, target: string) =>
    (
      bare(values(`${tables} UPDATE t SET ${target} = ${source};`)[target]) as {
        readonly mayError: boolean;
      }
    ).mayError;
  assert.equal(mayError("e", "f"), false);
  assert.equal(mayError("f", "e"), true);
  assert.equal(mayError("e", "s"), false);
  assert.equal(mayError("s", "r"), false);
  assert.equal(mayError("s", "e"), true);
  assert.equal(mayError("s", "v"), false);
  assert.equal(mayError("s", "l"), true);
  assert.equal(mayError("e", "w"), false);
  assert.equal(mayError("v", "e"), true);
});

test("mysql: a literal the column would store differently is altered", () => {
  const types = {
    a: "INT",
    c: "CHAR(3)",
    d: "DATETIME",
    e: "ENUM('one', 'two')",
    m: "DECIMAL(5, 2)",
    q: "SET('a', 'b')",
    s: "VARCHAR(3)",
    t: "TIME",
    u: "TIME(2)",
    w: "DATE",
    y: "YEAR",
    z: "BINARY(3)",
  };
  const create = `CREATE TABLE t (${Object.entries(types)
    .map(([name, type]) => `${name} ${type}`)
    .join(", ")});`;
  const stored = (assignment: string) => {
    const [value] = Object.values(values(`${create} UPDATE t SET ${assignment};`));
    return value!._tag === "Literal" ? value!.altered?.stored : value!._tag;
  };
  assert.deepEqual(
    [
      "a = 1.5",
      "a = '-2.5'",
      "m = 1.005",
      "c = 'a '",
      "s = 'abc '",
      "e = 'ONE'",
      "e = 2",
      "d = '2020-12-31 23:59:59.5'",
      "w = '2020-01-02 10:00:00'",
      "y = 5",
      "q = 'b,a'",
      "z = 'a'",
      "y = '0'",
      "y = '00'",
      "t = '10:00:00.6'",
      "t = '10:59:59.5'",
      "t = '-10:00:00.6'",
      "u = '10:00:00.285'",
    ].map(stored),
    [
      "2",
      "-3",
      "1.01",
      "'a'",
      "'abc'",
      "'one'",
      "'two'",
      "'2021-01-01 00:00:00'",
      "'2020-01-02'",
      "2005",
      "'a,b'",
      "'a\\0\\0'",
      "2000",
      "2000",
      "'10:00:01'",
      "'11:00:00'",
      "'-10:00:01'",
      "'10:00:00.29'",
    ],
  );
  for (const assignment of ["a = 7", "m = 1.50", "s = 'abc'", "e = 'one'", "y = 2020"]) {
    assert.equal(stored(assignment), undefined, assignment);
  }
  const literalOf = (assignment: string) =>
    Object.values(values(`${create} UPDATE t SET ${assignment};`))[0] as {
      readonly altered?: unknown;
      readonly domain?: unknown;
    };
  for (const assignment of ["y = 0", "y = '0000'", "t = '10:00:00'"]) {
    const { altered, domain } = literalOf(assignment);
    assert.ok(altered === undefined && domain !== undefined, assignment);
  }
  for (const assignment of [
    "d = '2020-01-01 00:00:75'",
    "d = '2020-01-01 00:75:00'",
    "t = '838:59:59.5'",
  ]) {
    const { altered, domain } = literalOf(assignment);
    assert.ok(altered === undefined && domain === undefined, assignment);
  }
});

test("mysql: conditions compare only what a collation keeps apart", () => {
  const shape = (where: string) =>
    bare(last(`${columns} DELETE FROM t WHERE ${where};`).rows.shape);
  const filtered = (condition: unknown) => ({ _tag: "Filtered", condition });
  const compare = (name: string, op: string, value: unknown) => ({
    _tag: "Compare",
    left: read(name),
    op,
    right: literal(value),
  });
  const unmodeled = (...names: string[]) => ({
    _tag: "OpaqueCondition",
    reads: names.map((name) => column(name)),
  });
  assert.deepEqual(
    shape("a > 0 AND NOT (x = 'v' OR b IS NOT NULL)"),
    filtered({
      _tag: "And",
      conditions: [
        compare("a", ">", 0),
        {
          _tag: "Not",
          condition: {
            _tag: "Or",
            conditions: [
              compare("x", "=", "v"),
              { _tag: "IsNull", negated: true, value: read("b") },
            ],
          },
        },
      ],
    }),
  );
  assert.deepEqual(shape("s = 'v'"), filtered(unmodeled("s")));
  assert.deepEqual(shape("a IN (1, 2)"), filtered(unmodeled("a")));
  assert.deepEqual(shape("a BETWEEN 1 AND b"), filtered(unmodeled("a", "b")));
});

test("mysql: UPDATE reads a column assigned earlier in the statement by its version", () => {
  const assigned = (source: string) =>
    (bare(last(source).assignments) as { column: string; value: unknown }[]).map(
      ({ column, value }) => [column, value],
    );
  const version = (name: string, count = 1) => ({ ...read(name), version: count });
  assert.deepEqual(assigned(`${columns} UPDATE t SET a = b, b = a;`), [
    ["a", read("b")],
    ["b", version("a")],
    ["u", now],
  ]);
  assert.deepEqual(assigned(`${columns} UPDATE t SET a = b, a = a, b = a, u = u;`), [
    ["a", read("b")],
    ["a", version("a")],
    ["b", version("a", 2)],
    ["u", read("u")],
  ]);
  // An unmodeled part lists the columns the assigned values were computed from.
  assert.deepEqual(assigned(`${columns} UPDATE t SET a = b, n = a + 1, b = n + a;`).slice(1, 3), [
    ["n", opaque(column("b"))],
    ["b", opaque(column("b"))],
  ]);
  const nested = assigned(`
    CREATE TABLE t (a INT, b INT, c BIGINT);
    UPDATE t SET a = 1, b = CASE WHEN a > 0 THEN 1 ELSE 2 END, c = a
    WHERE a IS NULL;`);
  assert.deepEqual(
    (nested[1]![1] as { branches: { when: { left: unknown } }[] }).branches[0]!.when.left,
    version("a"),
  );
  assert.deepEqual((nested[2]![1] as { value: unknown }).value, version("a"));
  assert.deepEqual(last(`${columns} UPDATE t SET a = 1, b = a WHERE a IS NULL;`).rows.shape, {
    _tag: "Filtered",
    condition: { _tag: "IsNull", negated: false, value: read("a") },
  });
});

test("mysql: UPDATE states defaults, ON UPDATE CURRENT_TIMESTAMP, domains and rows", () => {
  const flow = last(`
    CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, a INT NOT NULL DEFAULT 3, b BIGINT,
      u TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP);
    UPDATE t AS r SET r.a = r.b;`);
  assert.deepEqual(
    flow.assignments.map((item) => item.column),
    ["a", "u"],
  );
  assert.deepEqual(bare(flow.defaults), [
    { column: "id", value: identity },
    { column: "a", value: literal(3) },
  ]);
  assert.deepEqual(flow.rows, { shape: { _tag: "Total" }, sources: [table("t")] });
  assert.deepEqual(
    flow.domains!.reads.map((item) => [item.column.column, item.holds.null]),
    [["b", "maybe"]],
  );
  // The clock value always fits, so it is not checked.
  assert.deepEqual(
    flow.domains!.targets.map((item) => [item.column, item.accepts.nullable]),
    [["a", false]],
  );
});

test("mysql: INSERT assigns every column that is not generated", () => {
  const found = values(`
    CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, a INT DEFAULT 1, b INT,
      c DATETIME DEFAULT CURRENT_TIMESTAMP, d INT DEFAULT (b + 1), g INT AS (a) VIRTUAL,
      e ENUM('x', 'y') NOT NULL);
    INSERT INTO t (b) VALUES (2);`);
  assert.deepEqual(bare(found), {
    a: literal(1),
    b: literal(2),
    c: now,
    d: opaque(),
    e: literal("x"),
    id: identity,
  });
});

test("mysql: INSERT lowers several rows, and NULL or 0 in AUTO_INCREMENT as identity", () => {
  const create = "CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, a INT);";
  for (const id of ["NULL", "0", "'0'", "FALSE"]) {
    assert.deepEqual(values(`${create} INSERT INTO t VALUES (${id}, 1);`)["id"], identity, id);
  }
  const several = values(`${create} INSERT INTO t VALUES (7, 1), (NULL, 1);`);
  assert.equal(several["id"]!._tag, "Case");
  assert.deepEqual(bare(several["a"]), literal(1));
  assert.deepEqual(values(`${create} INSERT INTO t VALUES (1 + 1, 1);`)["id"], opaque());
  // A column named in a value reads the new row.
  assert.deepEqual(values(`${create} INSERT INTO t VALUES (1, id);`)["a"], opaque(column("id")));
});

test("mysql: referential actions are side writes, transitively; RESTRICT writes nothing", () => {
  const flows = data(
    flowsOf(`
      CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (id INT PRIMARY KEY, FOREIGN KEY (id) REFERENCES p (id) ON DELETE CASCADE);
      CREATE TABLE g (c INT, FOREIGN KEY (c) REFERENCES c (id) ON DELETE SET NULL);
      CREATE TABLE r (p INT, FOREIGN KEY (p) REFERENCES p (id) ON DELETE RESTRICT ON UPDATE NO ACTION);
      DELETE FROM p;
      UPDATE p SET id = 1;
      DELETE FROM r;`),
  );
  assert.deepEqual(
    flows.map((flow) => flow.sideWrites),
    [[table("c"), table("g")], [], []],
  );
});

test("mysql: the data flows of fitting writes pass the checks, and others are refused", () => {
  const before = "CREATE TABLE t (a INT, b BIGINT, s VARCHAR(5), t TEXT, y YEAR);";
  const model = run(toDatabaseSchema(parse(before)));
  const refused = (statement: string) =>
    checkDataFlows({
      after: model,
      answers: [],
      fitGuard: () => ({ _tag: "NoGuardPossible", coercion: "MySQL may alter it" }),
      flows: flowsOf(`${before} ${statement};`).slice(1),
      schema: model,
    }).refusals.length > 0;
  for (const statement of [
    "UPDATE t SET b = a",
    "UPDATE t SET a = b",
    "UPDATE t SET s = 'abc', t = 'abc'",
    "UPDATE t SET t = s",
    "UPDATE t SET s = trim(s)",
  ]) {
    assert.equal(refused(statement), false, statement);
  }
  for (const statement of [
    "UPDATE t SET s = t",
    "UPDATE t SET y = a",
    "UPDATE t SET a = 1.5",
    "UPDATE t SET s = 'abcdef'",
    "UPDATE t SET a = s",
  ]) {
    assert.equal(refused(statement), true, statement);
  }
});

test("mysql: toDataFlow reads externals and fails as the replay does", () => {
  const externals = run(toDatabaseSchema(parse("DECLARE EXTERNAL TABLE e.x (a INT);"))).externals!;
  assert.equal(data(flowsOf("DELETE FROM e.x;", externals))[0]!.write, "delete");
  assert.ok(
    Result.isFailure(run(Effect.result(dialect.toDataFlow!(parse("DELETE FROM missing;"))))),
  );
});
