// ADR 0048 Decision 7 (DMG-16): lowered values, affinity conversions and domains.
/* oxlint-disable unicorn/no-thenable -- ADR 0048 names the field. */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type { DataFlow, ValueExpression } from "@uncutsql/core";

import { checked, fitOf, flows } from "./fit-verdict.ts";

const structure = `CREATE TABLE t (
    id INTEGER PRIMARY KEY, name TEXT, i INTEGER, r REAL, n NUMERIC, b BLOB, f,
    req TEXT NOT NULL DEFAULT 'x', d DATETIME);
  CREATE TABLE s (name TEXT, i INTEGER, r REAL, b BLOB, a ANY) STRICT;
  CREATE TABLE k (code TEXT PRIMARY KEY, other INTEGER);
  CREATE TABLE w (code TEXT PRIMARY KEY, other INTEGER) WITHOUT ROWID;`;

const flow = (sql: string) => flows(`${structure}${sql}`).at(-1) as DataFlow;

const assigned = (sql: string) => flow(sql).assignments[0]!.value;
const set = (column: string, value: string, table = "t") =>
  assigned(`UPDATE ${table} SET ${column} = ${value};`);

const fit = (sql: string, column?: string) => fitOf(flow(sql), column);

const ref = (column: string, table = "t") => ({
  _tag: "Column" as const,
  column,
  table: { catalog: "main", name: table },
});
const text = (value: string) => ({
  _tag: "Literal",
  domain: { class: "sqlite:non-numeric", kind: "text", values: [value] },
  value,
});
/** Text that a numeric affinity would read as a number. */
const numericText = (value: string) => ({
  _tag: "Literal",
  domain: { kind: "text", values: [value] },
  value,
});
const number = (kind: "integer" | "real", value: number) => ({
  _tag: "Literal",
  domain: { kind, maximum: String(value), minimum: String(value) },
  value,
});
const integer = (value: number) => number("integer", value);
const call = (name: string, ...args: unknown[]) => ({
  _tag: "Call",
  args,
  function: name,
  mayError: false,
  volatile: false,
});
const kind = (value: ValueExpression) =>
  value._tag === "Convert" ? `${value.kind} ${value._tag}` : value._tag;
const altered = (value: ValueExpression) => (value._tag === "Literal" ? value.altered : undefined);

test("a literal is what the column stores after affinity", () => {
  assert.deepEqual(set("i", "'12abc'"), text("12abc"));
  assert.deepEqual(set("i", "'0x10'"), text("0x10"));
  assert.deepEqual(set("name", "'word'"), text("word"));
  assert.equal(fit("UPDATE t SET i = '12abc';"), "Fits");
  assert.deepEqual(set("i", "'12'"), integer(12));
  assert.deepEqual(set("r", "'12'"), number("real", 12));
  assert.deepEqual(set("r", "'1.5'"), number("real", 1.5));
  assert.deepEqual(set("name", "5"), numericText("5"));
  assert.deepEqual(set("name", "TRUE"), numericText("1"));
  assert.deepEqual(set("r", "4"), number("real", 4));
  assert.deepEqual(set("f", "'0012'"), numericText("0012"));
  assert.deepEqual(set("a", "'0012'", "s"), numericText("0012"));
  for (const column of ["i", "r", "n", "name"]) {
    assert.equal(fit(`UPDATE t SET ${column} = '7';`), "Fits", column);
  }
  // SQLite's spelling of a REAL is not reproduced.
  assert.equal(kind(set("name", "1.5")), "implicit Convert");
  assert.equal(fit("UPDATE t SET name = 1.5;"), "MayNotFit");
});

test("text stored as a differently spelled number is altered, and refused", () => {
  using database = new DatabaseSync(":memory:");
  database.exec(structure);
  for (const [table, column, written, stored] of [
    ["t", "i", "'0012'", "12"],
    ["t", "i", "' 12 '", "12"],
    ["t", "n", "'1e2'", "100"],
    ["t", "n", "'12.0'", "12"],
    ["t", "r", "'12.0'", "12.0"],
    ["t", "d", "'+5'", "5"],
    ["s", "i", "'0012'", "12"],
    ["s", "r", "'1e2'", "100.0"],
  ] as const) {
    const value = set(column, written, table);
    assert.deepEqual(altered(value), { stored, written }, `${table}.${column} ${written}`);
    database.exec(`DELETE FROM ${table}; INSERT INTO ${table} (${column}) VALUES (${written})`);
    const row = database.prepare(`SELECT CAST(${column} AS TEXT) AS kept FROM ${table}`).get()!;
    assert.equal(row["kept"], stored, `${table}.${column} ${written}`);
  }
  // A STRICT INTEGER refuses a fraction rather than altering it.
  assert.equal(altered(set("i", "'1.50'", "s")), undefined);
  assert.equal(fit("UPDATE s SET i = '1.50';"), "NeverFits");
  assert.throws(() => database.exec("INSERT INTO s (i) VALUES ('1.50')"));

  const before = "CREATE TABLE t (n INTEGER);";
  for (const migration of ["UPDATE t SET n = '0012';", "INSERT INTO t (n) VALUES (1), ('0012');"]) {
    assert.deepEqual(
      checked(before, migration).refusals.map((item) => item.code),
      ["AlteredLiteral"],
      migration,
    );
  }
  const defaulted = "CREATE TABLE t (a, n INTEGER DEFAULT '0012');";
  assert.deepEqual(
    checked(defaulted, "INSERT INTO t (a) VALUES (1);").refusals.map((item) => item.code),
    ["AlteredLiteral"],
  );
});

test("defaults and same-affinity copies fit; TEXT into NUMERIC may not", () => {
  const columns = "(a DATETIME, b INTEGER, c TEXT)";
  const before = `CREATE TABLE u ${columns}; CREATE TABLE v ${columns};`;
  const copied = flows(`${before} INSERT INTO v SELECT a, b, c FROM u;`).at(-1) as DataFlow;
  for (const column of ["a", "b", "c"]) {
    assert.equal(fitOf(copied, column), "Fits", column);
  }
  const defaulted = flows(
    `CREATE TABLE u (x, a DATETIME DEFAULT '2020-01-01', b BOOLEAN DEFAULT 1,
       c DECIMAL DEFAULT 0);
     INSERT INTO u (x) VALUES (1);`,
  ).at(-1) as DataFlow;
  for (const column of ["a", "b", "c"]) {
    assert.equal(fitOf(defaulted, column), "Fits", column);
  }
  assert.equal(fit("UPDATE t SET n = name;"), "MayNotFit");
  assert.equal(fit("INSERT INTO t (n) SELECT name FROM t;", "n"), "MayNotFit");
});

test("NULL into NOT NULL succeeds only on an empty source, never from VALUES", () => {
  const before = "CREATE TABLE t (a INTEGER);";
  const rebuild = checked(
    before,
    `CREATE TABLE n (a INTEGER, b TEXT NOT NULL);
     INSERT INTO n (a) SELECT a FROM t;
     DROP TABLE t;
     ALTER TABLE n RENAME TO t;`,
  );
  assert.deepEqual(rebuild.refusals, []);
  assert.deepEqual(
    rebuild.emptyOnly.map((item) => item.text),
    ["succeeds only if main.t is empty"],
  );
  const required = "CREATE TABLE t (a INTEGER, b TEXT NOT NULL);";
  assert.equal(fit("INSERT INTO t (req) VALUES (NULL);", "req"), "NeverFits");
  assert.deepEqual(
    checked(required, "INSERT INTO t (a, b) VALUES (1, NULL);").refusals.map((item) => item.code),
    ["NeverFits"],
  );
});

test("a value whose storage class may change is converted implicitly", () => {
  assert.deepEqual(set("i", "name"), {
    _tag: "Convert",
    domain: { kind: "integer" },
    failure: "garbage",
    from: "TEXT",
    kind: "implicit",
    mayError: false,
    to: "INTEGER",
    value: ref("name"),
  });
  assert.equal(fit("UPDATE t SET i = name;"), "MayNotFit");
  // The same affinity, and columns that keep everything, convert nothing.
  assert.deepEqual(set("n", "i"), ref("i"));
  assert.deepEqual(set("f", "name"), ref("name"));
  assert.deepEqual(set("b", "i"), ref("i"));
  assert.equal(kind(set("r", "i")), "implicit Convert");
});

test("casts are explicit conversions that may not fit", () => {
  assert.deepEqual(set("i", "CAST(name AS INTEGER)"), {
    _tag: "Convert",
    domain: { kind: "integer" },
    failure: "garbage",
    from: "TEXT",
    kind: "explicit",
    mayError: false,
    to: "INTEGER",
    value: ref("name"),
  });
  assert.equal(fit("UPDATE t SET i = CAST(name AS INTEGER);"), "MayNotFit");
  assert.equal(kind(set("name", "CAST(i AS INTEGER)")), "implicit Convert");
});

test("a cast keeps ±Infinity as a REAL and does not shorten text", () => {
  const domain = (column: string, value: string) =>
    (set(column, value) as Extract<ValueExpression, { _tag: "Convert" }>).domain;
  assert.deepEqual(domain("name", "CAST(i AS VARCHAR(10))"), { kind: "text" });
  for (const type of ["REAL", "NUMERIC"]) {
    assert.deepEqual(domain("r", `CAST(name AS ${type})`), {
      kind: "real",
      nonFinite: ["Infinity", "-Infinity"],
    });
  }
});

test("CASE lowers its conditions as WHERE does", () => {
  const isNull = { _tag: "IsNull", negated: false, value: ref("name") };
  assert.deepEqual(set("i", "CASE WHEN name IS NULL THEN 1 ELSE 2 END"), {
    _tag: "Case",
    branches: [{ then: integer(1), when: isNull }],
    else: integer(2),
  });
  assert.deepEqual(set("name", "CASE name WHEN 'a' THEN 'b' WHEN f THEN NULL END"), {
    _tag: "Case",
    branches: [
      {
        then: text("b"),
        when: {
          _tag: "Compare",
          left: ref("name"),
          op: "=",
          right: { _tag: "Literal", value: "a" },
        },
      },
      {
        then: { _tag: "Null" },
        when: {
          _tag: "OpaqueCondition",
          reads: ["f", "name"].map((column) => ({ column, table: ref(column).table })),
        },
      },
    ],
    else: { _tag: "Null" },
  });
  assert.equal(fit("UPDATE t SET i = CASE WHEN name IS NULL THEN 1 ELSE 2 END;"), "Fits");
  assert.equal(kind(set("i", "CASE WHEN f THEN 'a' ELSE 2 END")), "implicit Convert");
});

test("core functions lower; the others stay opaque", () => {
  assert.deepEqual(set("i", "length(name)"), call("length", ref("name")));
  assert.equal(fit("UPDATE t SET i = length(name);"), "Fits");
  assert.deepEqual(
    set("name", "coalesce(name, 'x')", "s"),
    call("coalesce", ref("name", "s"), text("x")),
  );
  assert.equal(fit("UPDATE s SET name = coalesce(name, 'x');"), "Fits");
  assert.deepEqual(set("name", "ifnull(name, 'x')", "s"), set("name", "coalesce(name, 'x')", "s"));
  assert.deepEqual(
    set("name", "substring(name, 1, 2)", "s"),
    call("substr", ref("name", "s"), integer(1), integer(2)),
  );
  for (const value of ["lower(name)", "upper(name)", "trim(name)", "ltrim(name, 'x')"]) {
    assert.equal(set("name", value)._tag, "Call", value);
  }
  assert.equal(set("name", "rtrim(name) || nullif(name, '')")._tag, "Call");
  for (const value of [
    // A TEXT column of an ordinary table may hold a BLOB, whose substring is one.
    "substr(name, 1)",
    "length(i)",
    "name || i",
    "replace(name, 'a', 'b')",
    "max(name, 'a')",
    "name + 1",
  ]) {
    assert.equal(set("f", value)._tag, "Opaque", value);
  }
});

test("STRICT tables refuse what they cannot store and convert the rest", () => {
  assert.equal(fit("UPDATE s SET i = '12abc';"), "NeverFits");
  assert.equal(fit("UPDATE s SET b = 'x';"), "NeverFits");
  assert.deepEqual(set("name", "5", "s"), numericText("5"));
  assert.deepEqual(set("i", "i", "s"), ref("i", "s"));
  assert.equal(kind(set("i", "t.i FROM t", "s")), "Opaque");
  const copied = flow("INSERT INTO s (i) SELECT i FROM t;").assignments;
  assert.equal(kind(copied.find((item) => item.column === "i")!.value), "implicit Convert");
});

test("inserted rows are lowered, with a NULL rowid taking the next one", () => {
  const inserted = (sql: string, column: string) =>
    flow(sql).assignments.find((item) => item.column === column)!.value;
  assert.deepEqual(inserted("INSERT INTO t (i) VALUES ('1');", "i"), integer(1));
  assert.deepEqual(inserted("INSERT INTO t (i) VALUES (1), (1);", "i"), integer(1));
  assert.equal(inserted("INSERT INTO t (i) VALUES (1), (2);", "i")._tag, "Case");
  assert.equal(fit("INSERT INTO t (i) VALUES (1), (2);", "i"), "Fits");
  assert.equal(fit("INSERT INTO t (i) VALUES (1), ('a');", "i"), "Fits");
  assert.equal(fit("INSERT INTO t (i) VALUES (1), (x'00'), (1.5);", "i"), "Fits");
  assert.equal(inserted("INSERT INTO t (id) VALUES (NULL);", "id")._tag, "Call");
  assert.equal(fit("INSERT INTO t (id) SELECT i FROM t;", "id"), "MayNotFit");
  assert.deepEqual(
    inserted("INSERT INTO t (name) SELECT lower(name) FROM s;", "name"),
    call("lower", ref("name", "s")),
  );
  assert.equal(inserted("INSERT INTO t (i) SELECT length(name) FROM s, t;", "i")._tag, "Opaque");
});

test("domains say what the target accepts and what the reads hold", () => {
  const { domains } = flow("UPDATE t SET name = req WHERE id = 1;");
  assert.deepEqual(domains!.reads, [
    {
      column: { column: "id", table: ref("id").table },
      holds: {
        null: "never",
        values: [
          {
            kind: "integer",
            maximum: "9223372036854775807",
            minimum: "-9223372036854775808",
            precision: { digits: 64, radix: 2 },
          },
        ],
      },
    },
    {
      column: { column: "req", table: ref("req").table },
      holds: { null: "never", values: [{ kind: "text" }, { kind: "binary" }] },
    },
  ]);
  const accepts = (sql: string) =>
    Object.fromEntries(flow(sql).domains!.targets.map((item) => [item.column, item.accepts]));
  const nonNumeric = { class: "sqlite:non-numeric", kind: "text" };
  const real = [
    { kind: "real", nonFinite: ["Infinity", "-Infinity"] },
    nonNumeric,
    { kind: "binary" },
  ];
  const numeric = [{ kind: "integer" }, ...real];
  const textual = [{ kind: "text" }, { kind: "binary" }];
  assert.deepEqual(accepts("DELETE FROM t;"), {
    b: { nullable: true, values: "anything" },
    d: { nullable: true, values: numeric },
    f: { nullable: true, values: "anything" },
    i: { nullable: true, values: numeric },
    id: { nullable: false, values: [{ kind: "integer" }] },
    n: { nullable: true, values: numeric },
    name: { nullable: true, values: textual },
    r: { nullable: true, values: real },
    req: { nullable: false, values: textual },
  });
  // A PRIMARY KEY that is not the rowid takes NULL, except WITHOUT ROWID.
  assert.equal(accepts("DELETE FROM k;")["code"]!.nullable, true);
  assert.equal(accepts("DELETE FROM w;")["code"]!.nullable, false);
  assert.equal(accepts("DELETE FROM s;")["a"]!.values, "anything");
  assert.deepEqual(accepts("DELETE FROM s;")["b"]!.values, [{ kind: "binary" }]);
});

const sourced = `CREATE TABLE t (
    id INTEGER PRIMARY KEY, n NUMERIC, d DECIMAL(10, 2), flag BOOLEAN, i INTEGER, v TEXT);
  CREATE TABLE s (id INTEGER PRIMARY KEY, t TEXT);
  CREATE TABLE q (id INTEGER PRIMARY KEY, i INTEGER, v TEXT) STRICT;
`;
const sourcedSet = (sql: string) =>
  (flows(`${sourced}${sql};`).at(-1) as DataFlow).assignments[0]!.value;
const updateFrom = (value: string, column = "n") =>
  `UPDATE t SET ${column} = ${value} FROM s WHERE s.id = t.id`;
const fromSource = { _tag: "Opaque", reads: [{ column: "t", table: ref("t", "s").table }] };

const explicitCasts = [
  updateFrom("CAST(s.t AS INTEGER)"),
  updateFrom("(CAST(s.t AS NUMERIC))"),
  "UPDATE t SET n = CAST(v AS NUMERIC)",
  "UPDATE t SET d = CAST(v AS NUMERIC)",
  "UPDATE t SET flag = CAST(v AS NUMERIC)",
  "UPDATE t SET i = CAST(v AS DECIMAL)",
];

test("UPDATE … FROM lowers a top-level explicit cast, and no other value", () => {
  assert.deepEqual(sourcedSet(updateFrom("(CAST(s.t AS INTEGER))")), {
    _tag: "Convert",
    domain: { kind: "integer" },
    failure: "garbage",
    from: "no type",
    kind: "explicit",
    mayError: false,
    to: "INTEGER",
    value: fromSource,
  });
  const numeric = sourcedSet(updateFrom("CAST(s.t AS NUMERIC)"));
  assert.equal(kind(numeric), "explicit Convert");
  assert.deepEqual((numeric as Extract<ValueExpression, { _tag: "Convert" }>).value, fromSource);
  assert.deepEqual(sourcedSet(updateFrom("s.t")), fromSource);
});

test("a cast to a number into a numeric column is not converted again", () => {
  for (const sql of explicitCasts) {
    assert.equal(kind(sourcedSet(sql)), "explicit Convert", sql);
  }
  for (const sql of [
    updateFrom("CAST(s.t AS TEXT)"),
    "UPDATE t SET i = CAST(v AS TEXT)",
    "UPDATE q SET i = CAST(v AS NUMERIC)",
    "UPDATE t SET n = CASE WHEN id THEN CAST(v AS NUMERIC) END",
  ]) {
    assert.equal(kind(sourcedSet(sql)), "implicit Convert", sql);
  }
});

test("a top-level explicit cast asks for no fit guard", () => {
  const refused = (sql: string) =>
    checked(sourced, `${sql};`, () => ({
      _tag: "NoGuardPossible",
      coercion: "test",
    })).refusals.filter(({ code }) => code === "NoFitGuard").length;
  for (const sql of explicitCasts) {
    assert.equal(refused(sql), 0, sql);
  }
  assert.equal(refused(updateFrom("s.t")), 1);
});

const columnValue = (sql: string, column: string) =>
  flow(sql).assignments.find((item) => item.column === column)!.value;
const unmodeled = (...columns: readonly (readonly [string, string])[]) => ({
  _tag: "Opaque",
  reads: columns.map(([column, table]) => ({ column, table: { catalog: "main", name: table } })),
});
const cast = (to: string, value: unknown, from = "no type") => ({
  _tag: "Convert",
  domain: { kind: "text" },
  failure: "garbage",
  from,
  kind: "explicit",
  mayError: false,
  to,
  value,
});
const anyOf = (first: unknown, last: unknown) => ({
  _tag: "Case",
  branches: [{ then: first, when: { _tag: "OpaqueCondition", reads: [] } }],
  else: last,
});

test("INSERT … SELECT not from one table lowers only its top-level casts", () => {
  const joined =
    "INSERT INTO t (name, req) SELECT (CAST(k.other AS TEXT)), w.code FROM k JOIN w ON 1;";
  const converted = columnValue(joined, "name");
  assert.equal(kind(converted), "explicit Convert");
  assert.deepEqual((converted as { value: unknown }).value, unmodeled(["other", "k"]));
  assert.deepEqual(columnValue(joined, "req"), unmodeled(["code", "w"]));
  assert.equal(flow(joined).rows.shape._tag, "MayMultiply");
  assert.equal(
    kind(columnValue("INSERT INTO t (name) SELECT CAST(1 AS TEXT);", "name")),
    "explicit Convert",
  );
  assert.equal(columnValue("INSERT INTO t (name) SELECT 'a';", "name")._tag, "Opaque");
});

test("an upsert column holds the inserted value or the updated one", () => {
  const upsert = (value: string, update: string) =>
    columnValue(
      `INSERT INTO t (id, name) VALUES (1, ${value}) ON CONFLICT (id) DO UPDATE SET name = ${update};`,
      "name",
    );
  assert.deepEqual(upsert("'a'", "excluded.name"), text("a"));
  assert.deepEqual(upsert("'a'", '"EXCLUDED".NAME'), text("a"));
  assert.deepEqual(upsert("'a'", "t.req"), anyOf(text("a"), unmodeled(["req", "t"])));
  const merged = upsert("CAST(1 AS TEXT)", "CAST(t.req AS TEXT)") as Extract<
    ValueExpression,
    { _tag: "Convert" }
  >;
  assert.deepEqual(
    [merged.kind, merged.to, merged.from, merged.value._tag],
    ["explicit", "TEXT", "no type", "Case"],
  );
  assert.equal(upsert("CAST(1 AS TEXT)", "CAST(t.req AS BLOB)")._tag, "Case");
  // `excluded.x` reads what the inserted value of `x` reads.
  assert.deepEqual(
    columnValue(
      `INSERT INTO t (name, req) SELECT code, 'r' FROM k WHERE 1
       ON CONFLICT DO UPDATE SET req = CAST(excluded.name AS TEXT);`,
      "req",
    ),
    anyOf(text("r"), cast("TEXT", unmodeled(["code", "k"]))),
  );
});
