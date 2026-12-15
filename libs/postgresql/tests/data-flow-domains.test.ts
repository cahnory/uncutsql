// ADR 0048 Decision 7, "Value domains and fit outcomes": lowered values, their domains and what
// core concludes from them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { checkDataFlows } from "@uncutsql/core";
import type { ValueExpression } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { lastFlow, verdict } from "./fit-verdict.ts";

const structure = `CREATE TYPE e AS ENUM ('on', 'off');
  CREATE TABLE t (
    id integer PRIMARY KEY, name text, long varchar(255), short varchar(50), code character(2),
    n integer, big bigint, m numeric, price numeric(6, 2), r real, s e, flag boolean,
    seen timestamp, day date, must text NOT NULL DEFAULT 'x');
`;

const flow = (sql: string) => lastFlow(`${structure}${sql};`);

const valueOf = (expression: string, into: string) =>
  flow(`UPDATE t SET ${into} = ${expression}`).assignments[0]!.value;

const fit = (expression: string, into: string) =>
  verdict(flow(`UPDATE t SET ${into} = ${expression}`), into);

const conversion = (value: ValueExpression) => {
  assert.equal(value._tag, "Convert");
  const { failure, from, kind, to } = value as Extract<ValueExpression, { _tag: "Convert" }>;
  return [kind, failure, from, to];
};

test("a longer or unbounded text may not fit a bounded column; a longer literal never does", () => {
  assert.deepEqual(conversion(valueOf("long", "short")), [
    "implicit",
    "garbage",
    "character varying(255)",
    "character varying(50)",
  ]);
  assert.equal(fit("long", "short"), "MayNotFit");
  assert.equal(fit("name", "short"), "MayNotFit");
  assert.equal(fit("short", "long"), "Fits");
  assert.equal(fit(`'${"a".repeat(60)}'`, "short"), "NeverFits");
  assert.equal(fit(`'${"é".repeat(50)}'`, "short"), "Fits");
  // PostgreSQL truncates trailing spaces on assignment, so excess spaces prove nothing.
  assert.equal(fit(`'a${" ".repeat(60)}'`, "short"), "MayNotFit");
});

test("a rounding assignment may not fit; a raising one fits", () => {
  assert.deepEqual(conversion(valueOf("m", "n")), ["implicit", "garbage", "numeric", "integer"]);
  assert.equal(fit("m", "n"), "MayNotFit");
  assert.equal(fit("m", "price"), "MayNotFit");
  assert.equal(fit("big", "r"), "MayNotFit");
  assert.deepEqual(conversion(valueOf("big", "n")), ["implicit", "error", "bigint", "integer"]);
  assert.equal(fit("big", "n"), "Fits");
  assert.equal(fit("n", "price"), "Fits");
  assert.deepEqual(conversion(valueOf("seen", "day")), [
    "implicit",
    "garbage",
    "timestamp without time zone",
    "date",
  ]);
  assert.equal(fit("seen", "day"), "MayNotFit");
});

test("a float's text may be rounded, and a float literal keeps only digits always printed", () => {
  assert.deepEqual(conversion(valueOf("r", "name")), ["implicit", "garbage", "real", "text"]);
  assert.equal(fit("r", "name"), "MayNotFit");
  assert.equal(conversion(valueOf("r::text", "name"))[1], "garbage");
  assert.equal(fit("1.5", "r"), "Fits");
  assert.equal(fit("100000", "r"), "Fits");
  // Exact as a real, but printed with at most 6 digits when `extra_float_digits` is 0.
  assert.equal(fit("123456.78125", "r"), "MayNotFit");
  const double = (literal: string) =>
    verdict(flow(`CREATE TABLE u (d double precision); UPDATE u SET d = ${literal}`), "d");
  assert.equal(double("0.123456789012345"), "Fits");
  assert.equal(double("0.30000000000000004"), "MayNotFit");
});

test("a bare character is character(1) and truncates silently when cast to", () => {
  const sql = "CREATE TABLE u (c character); UPDATE u SET c = ";
  // The cast's target is `character(1)`, so its domain holds one character.
  const cast = lastFlow(`${sql}'abc'::character`).assignments[0]!.value;
  assert.deepEqual(conversion(cast), ["explicit", "garbage", "text", "character(1)"]);
  assert.deepEqual((cast as Extract<ValueExpression, { _tag: "Convert" }>).domain, {
    kind: "text",
    maxLength: 1,
  });
  // A column declared `character` holds one character too.
  assert.equal(verdict(lastFlow(`${sql}'ab'`), "c"), "NeverFits");
  assert.equal(verdict(lastFlow(`${sql}'a'`), "c"), "Fits");
  assert.equal(verdict(lastFlow(`${sql}'a'::character`), "c"), "Fits");
});

test("json into jsonb may drop duplicate keys, so its failure is garbage", () => {
  const sql = "CREATE TABLE u (j json, jb jsonb); UPDATE u SET jb = ";
  for (const [expression, kind] of [
    ["j", "implicit"],
    ["j::jsonb", "explicit"],
  ] as const) {
    const value = lastFlow(`${sql}${expression}`).assignments[0]!.value;
    assert.deepEqual(conversion(value), [kind, "garbage", "json", "jsonb"], expression);
    assert.equal((value as Extract<ValueExpression, { _tag: "Convert" }>).mayError, true);
  }
});

test("number and enum literals fit; a text column into an enum column may not", () => {
  assert.equal(fit("3", "n"), "Fits");
  assert.equal(fit("-3.50", "price"), "Fits");
  assert.equal(fit("'off'", "s"), "Fits");
  // There is no assignment cast from text to an enum.
  assert.equal(valueOf("name", "s")._tag, "Opaque");
  assert.equal(fit("name", "s"), "MayNotFit");
  assert.deepEqual(conversion(valueOf("name::e", "s")), ["explicit", "error", "text", "public.e"]);
  assert.equal(fit("name::e", "s"), "Fits");
});

test("a cast keeps the type's non-finite values; a literal has none", () => {
  const double = { kind: "real", precision: { digits: 53, radix: 2 } };
  const domainOf = (expression: string) => {
    const sql = `CREATE TABLE u (n integer, d double precision); UPDATE u SET d = ${expression}`;
    const { value } = lastFlow(sql).assignments[0]!;
    assert.ok(value._tag === "Convert" || value._tag === "Literal", expression);
    return value.domain;
  };
  assert.deepEqual(domainOf("n::double precision"), {
    ...double,
    nonFinite: ["NaN", "Infinity", "-Infinity"],
  });
  assert.deepEqual(domainOf("1.5"), {
    ...double,
    maximum: "1.5",
    minimum: "1.5",
  });
});

test("explicit casts raise or alter silently", () => {
  const cast = (expression: string, into: string) => conversion(valueOf(expression, into));
  assert.deepEqual(cast("CAST(name AS integer)", "n"), ["explicit", "error", "text", "integer"]);
  for (const [expression, into] of [
    ["long::varchar(50)", "short"],
    ["CAST(name AS character(2))", "code"],
    ["m::numeric(6, 2)", "price"],
    ["m::integer", "n"],
    ["r::bigint", "big"],
  ] as const) {
    assert.equal(cast(expression, into)[1], "garbage", expression);
  }
  assert.equal(fit("name::varchar(50)", "short"), "MayNotFit");
  assert.deepEqual(valueOf("NULL::integer", "n"), { _tag: "Null" });
  assert.deepEqual(conversion(valueOf("(n + 1)::text", "name")), [
    "explicit",
    "garbage",
    "unknown",
    "text",
  ]);
});

test("CASE and the core functions are lowered, anything else is Opaque", () => {
  const functionOf = (expression: string, into = "name") => {
    const value = valueOf(expression, into);
    return value._tag === "Call" ? value.function : value._tag;
  };
  for (const [expression, name] of [
    ["lower(name)", "lower"],
    ["upper(name)", "upper"],
    ["btrim(name, ' ')", "trim"],
    ["ltrim(name)", "ltrim"],
    ["rtrim(name)", "rtrim"],
    ["substr(name, 2)", "substr"],
    [`"substring"(name, 1, 3)`, "substr"],
    ["coalesce(name, 'x')", "coalesce"],
    ["nullif(name, '')", "nullif"],
    ["name || '-' || long::text", "concat"],
    ["concat(name, 'x')", "Opaque"],
    ["name || n", "Opaque"],
    ["greatest(name, 'x')", "Opaque"],
    ["md5(name)", "Opaque"],
  ] as const) {
    assert.equal(functionOf(expression), name, expression);
  }
  assert.equal(fit("length(name)", "big"), "Fits");
  assert.equal(fit("substr(name, 1, 50)", "short"), "Fits");
  assert.equal(fit("coalesce(short, '')", "short"), "Fits");
  assert.equal(fit("nullif(name, '')", "must"), "MayNotFit");

  const value = valueOf("CASE WHEN n IS NULL THEN 'a' WHEN md5(name) = 'x' THEN 'b' END", "name");
  assert.equal(value._tag, "Case");
  const found = value as Extract<ValueExpression, { _tag: "Case" }>;
  assert.deepEqual(
    found.branches.map(({ when }) => when._tag),
    ["IsNull", "OpaqueCondition"],
  );
  assert.deepEqual(found.else, { _tag: "Null" });
});

test("PostgreSQL's signatures bound length and unbound lower and upper", () => {
  for (const name of ["length", "char_length"]) {
    const value = valueOf(`${name}(name)`, "n");
    assert.deepEqual(conversion(value), ["implicit", "error", "integer", "integer"]);
    const { mayError, value: inner } = value as Extract<ValueExpression, { _tag: "Convert" }>;
    assert.equal(mayError, false);
    assert.equal(inner._tag === "Call" && inner.function, "length");
    assert.equal(fit(`${name}(name)`, "n"), "Fits");
  }

  const argument = (expression: string) => {
    const value = valueOf(expression, "name");
    assert.equal(value._tag, "Call");
    return (value as Extract<ValueExpression, { _tag: "Call" }>).args[0]!;
  };
  for (const name of ["lower", "upper"]) {
    const widened = argument(`${name}(short)`);
    assert.deepEqual(conversion(widened), ["implicit", "error", "character varying(50)", "text"]);
    assert.equal((widened as Extract<ValueExpression, { _tag: "Convert" }>).mayError, false);
    assert.equal(fit(`${name}(short)`, "short"), "MayNotFit");
    assert.equal(fit(`${name}('a')`, "short"), "MayNotFit");
  }
  for (const name of ["btrim", "ltrim", "rtrim"]) {
    assert.equal(argument(`${name}(short)`)._tag, "Column", name);
    assert.equal(fit(`${name}(short)`, "short"), "Fits", name);
  }
  assert.equal(argument("substr(short, 1)")._tag, "Column");

  // "ß" upper-cases to "SS".
  const narrow = flow("CREATE TABLE u (name varchar(3)); UPDATE u SET name = upper(name)");
  assert.equal(verdict(narrow, "name"), "MayNotFit");
});

test("inserted rows, selected columns and defaults are lowered", () => {
  const values = flow("INSERT INTO t (id, short) VALUES (1, 'a'), (2, 'b')");
  assert.equal(verdict(values, "id"), "Fits");
  assert.equal(verdict(values, "short"), "Fits");
  assert.equal(verdict(values, "must"), "Fits");
  const long = "a".repeat(60);
  assert.equal(
    verdict(flow(`INSERT INTO t (id, short) VALUES (1, 'a'), (2, '${long}')`), "short"),
    "MayNotFit",
  );
  assert.equal(verdict(flow("INSERT INTO t (name) VALUES ('a')"), "id"), "NeverFits");

  const selected = flow("INSERT INTO t (id, short, n) SELECT id, long, length(name) FROM t");
  assert.equal(verdict(selected, "id"), "Fits");
  assert.equal(verdict(selected, "short"), "MayNotFit");
});

test("domains state what columns hold and accept", () => {
  const { table, ...domains } = flow("UPDATE t SET must = short").domains!;
  assert.equal(table?.name, "t");
  assert.deepEqual(domains, {
    reads: [
      {
        column: { column: "short", table: { name: "t", schema: "public" } },
        holds: { null: "maybe", values: [{ kind: "text", maxLength: 50 }] },
      },
    ],
    targets: [{ accepts: { nullable: false, values: [{ kind: "text" }] }, column: "must" }],
  });
  const deleted = flow("DELETE FROM t").domains!;
  assert.deepEqual([deleted.reads, deleted.targets], [[], []]);
});

test("a BEFORE row trigger on the write leaves the domains out", () => {
  const trigger = (timing: string, level: string) =>
    `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER g ${timing} UPDATE OF name ON t FOR EACH ${level} EXECUTE FUNCTION f();\n`;
  assert.equal(flow(`${trigger("BEFORE", "ROW")}UPDATE t SET name = 'a'`).domains, undefined);
  for (const sql of [
    `${trigger("BEFORE", "ROW")}UPDATE t SET short = 'a'`,
    `${trigger("AFTER", "ROW")}UPDATE t SET name = 'a'`,
    `${trigger("BEFORE", "STATEMENT")}UPDATE t SET name = 'a'`,
  ]) {
    assert.ok(flow(sql).domains, sql);
  }
});

const pair = (from: string, to: string) =>
  verdict(lastFlow(`CREATE TABLE u (a ${from}, b ${to}); UPDATE u SET b = a;`), "b");

test("fractional seconds, time zones, jsonb and uuid are distinguished", () => {
  for (const type of ["timestamp", "time", "interval"]) {
    assert.equal(pair(`${type}(6)`, `${type}(0)`), "MayNotFit", type);
    assert.equal(pair(type, `${type}(3)`), "MayNotFit", type);
    assert.equal(pair(`${type}(0)`, `${type}(6)`), "Fits", type);
    assert.equal(pair(`${type}(0)`, type), "Fits", type);
    assert.equal(pair(type, type), "Fits", type);
  }
  for (const [from, to] of [
    ["timestamptz", "timestamp"],
    ["timetz", "time"],
  ] as const) {
    assert.equal(pair(from, to), "MayNotFit", from);
    assert.equal(pair(to, from), "MayNotFit", to);
  }
  assert.equal(pair("json", "jsonb"), "MayNotFit");
  assert.equal(pair("jsonb", "json"), "Fits");
  assert.equal(pair("text", "uuid"), "MayNotFit");
  assert.equal(pair("uuid", "text"), "Fits");
});

test("range, multirange and tsvector values are text of any content under their own label", () => {
  for (const type of ["int4range", "tstzrange", "int8multirange", "tsvector"]) {
    assert.equal(pair(type, type), "Fits", type);
    assert.equal(pair("text", type), "MayNotFit", type);
    assert.equal(pair(type, "text"), "Fits", type);
  }
  assert.equal(pair("int4range", "int8range"), "MayNotFit");
  assert.equal(pair("int4range", "int4multirange"), "MayNotFit");
  assert.equal(pair("tsvector", "int4range"), "MayNotFit");
  assert.equal(pair("uuid", "tsvector"), "MayNotFit");
});

test("a typed constant is a Literal; it carries a domain only for a checked type", () => {
  const typed = (type: string, written: string) => {
    const extension = type === "citext" ? "CREATE EXTENSION citext; " : "";
    const statement = lastFlow(
      `${extension}CREATE TABLE u (v ${type}); UPDATE u SET v = ${written};`,
    );
    const { value } = statement.assignments[0]!;
    return value._tag === "Literal"
      ? [value.domain, verdict(statement, "v")]
      : [value._tag, verdict(statement, "v")];
  };
  // A checked domain keeps the rule: valid input that prints back equal.
  assert.deepEqual(typed("uuid", "uuid 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'"), [
    { class: "postgresql:uuid", kind: "text", values: ["a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"] },
    "Fits",
  ]);
  // Input that does not print back equal is a conversion, which does not fit.
  assert.equal(typed("uuid", "uuid 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11'")[0], "Convert");
  // A type whose input the dialect does not check (an extension type): a Literal without domain,
  // so no fit is proven from it (its own column holds anything).
  assert.equal(typed("citext", "citext 'A'")[0], undefined);
  // Bit strings and intervals have a label, not a value domain: the text is converted, never a
  // proven Literal.
  for (const [type, written] of [
    ["bit varying", "bit varying '101'"],
    ["interval day", "interval '1' day"],
  ] as const) {
    assert.equal(typed(type, written)[0], "Convert", written);
  }
});

test("time, timestamp and uuid literals state their class and digits", () => {
  const literal = (type: string, written: string) => {
    const statement = lastFlow(`CREATE TABLE u (v ${type}); UPDATE u SET v = '${written}';`);
    const { value } = statement.assignments[0]!;
    return value._tag === "Literal" ? [value.domain, verdict(statement, "v")] : value._tag;
  };
  assert.deepEqual(literal("time", "04:05:06.5"), [
    { class: "postgresql:time", fractionalDigits: 1, kind: "time" },
    "Fits",
  ]);
  assert.deepEqual(literal("timestamp(0)", "2020-01-02 04:05:06"), [
    { class: "postgresql:timestamp", fractionalDigits: 0, kind: "timestamp" },
    "Fits",
  ]);
  const uuid = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
  assert.deepEqual(literal("uuid", uuid), [
    { class: "postgresql:uuid", kind: "text", values: [uuid] },
    "Fits",
  ]);
  for (const other of [uuid.toUpperCase(), uuid.replaceAll("-", ""), `{${uuid}}`]) {
    assert.equal(literal("uuid", other), "Opaque", other);
  }
});

const sourced = `CREATE TABLE t (id integer PRIMARY KEY, a text, c varchar(50), n integer, x numeric);
  CREATE TABLE s (id integer PRIMARY KEY, c varchar(255));
`;

const unknownCast = (to: string, domain: object, ...columns: string[]) => ({
  _tag: "Convert",
  domain,
  failure: "garbage",
  from: "unknown",
  kind: "explicit",
  mayError: true,
  to,
  value: {
    _tag: "Opaque",
    reads: columns.map((column) => ({ column, table: { name: "t", schema: "public" } })),
  },
});

const explicitCasts = [
  "UPDATE t SET n = floor(x)::integer",
  "UPDATE t SET a = CAST(split_part(a, ',', 1) AS text)",
  "UPDATE t SET n = CAST(n + 1 AS integer)",
  "UPDATE t SET c = CAST(s.c AS varchar(50)) FROM s WHERE s.id = t.id",
  "UPDATE t SET x = CAST(x + 1 AS numeric)",
  "UPDATE t SET x = CAST(s.c AS numeric) FROM s WHERE s.id = t.id",
];

test("an explicit cast over an unmodeled operand is an explicit Convert over Opaque", () => {
  const values = explicitCasts
    .slice(0, 3)
    .map((sql) => lastFlow(`${sourced}${sql};`).assignments[0]!.value);
  const integer = {
    kind: "integer",
    maximum: "2147483647",
    minimum: "-2147483648",
    precision: { digits: 32, radix: 2 },
  };
  assert.deepEqual(values, [
    unknownCast("integer", integer, "x"),
    unknownCast("text", { kind: "text" }, "a"),
    unknownCast("integer", integer, "n"),
  ]);
});

test("UPDATE … FROM lowers a top-level explicit cast, and no other value", () => {
  const set = (value: string) =>
    lastFlow(`${sourced}UPDATE t SET c = ${value} FROM s WHERE s.id = t.id;`).assignments[0]!.value;
  const reads = [{ column: "c", table: { name: "s", schema: "public" } }];
  assert.deepEqual(set("CAST(s.c AS varchar(50))"), {
    ...unknownCast("character varying(50)", { kind: "text", maxLength: 50 }),
    value: { _tag: "Opaque", reads },
  });
  assert.deepEqual(set("s.c"), { _tag: "Opaque", reads });
});

test("a top-level explicit cast asks for no fit guard", () => {
  const model = (sql: string) =>
    Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));
  const refused = (sql: string) => {
    const migration = `${sourced}${sql};`;
    return checkDataFlows({
      after: model(migration),
      answers: [],
      fitGuard: () => ({ _tag: "NoGuardPossible", coercion: "test" }),
      flows: [lastFlow(migration)],
      schema: model(sourced),
      typeChange: dialect.typeChange,
    }).refusals.filter(({ code }) => code === "NoFitGuard").length;
  };
  assert.deepEqual(
    explicitCasts.map(refused),
    explicitCasts.map(() => 0),
  );
  assert.equal(refused("UPDATE t SET c = s.c FROM s WHERE s.id = t.id"), 1);
});

const inserted = (sql: string, column: string) =>
  flow(sql).assignments.find((item) => item.column === column)!.value;
const top = (value: ValueExpression) =>
  value._tag === "Convert" ? `${value.kind} ${value.from} ${value.to}` : value._tag;
const source = "CREATE TABLE a (v integer, w text); CREATE TABLE b (v integer, w text);";

test("INSERT … SELECT not from one relation models only its top-level casts", () => {
  const joined = `${source} INSERT INTO t (id, short, name)
    SELECT a.v, a.w::varchar(50), b.w FROM a JOIN b ON a.v = b.v`;
  assert.equal(top(inserted(joined, "short")), "explicit unknown character varying(50)");
  assert.equal(inserted(joined, "id")._tag, "Opaque");
  assert.equal(inserted(joined, "name")._tag, "Opaque");
  assert.equal(flow(joined).rows.shape._tag, "MayMultiply");
  assert.equal(
    top(inserted("INSERT INTO t (id) SELECT CAST(1 AS integer)", "id")),
    "explicit integer integer",
  );
  const grouped = `${source} INSERT INTO t (name, id) SELECT w, count(*)::integer FROM a GROUP BY w`;
  assert.equal(inserted(grouped, "name")._tag, "Opaque");
  assert.equal(top(inserted(grouped, "id")), "explicit unknown integer");
});

test("an upsert column holds the inserted value or the updated one", () => {
  const upsert = (value: string, update: string) =>
    inserted(
      `INSERT INTO t (id, name) VALUES (1, ${value}) ON CONFLICT (id) DO UPDATE SET name = ${update}`,
      "name",
    );
  assert.deepEqual(upsert("'a'", "excluded.name"), upsert("'a'", "EXCLUDED.NAME"));
  assert.equal(upsert("'a'", "excluded.name")._tag, "Literal");
  assert.equal(upsert("'a'", "t.must")._tag, "Case");
  const merged = upsert("1::text", "t.long::text");
  assert.equal(top(merged), "explicit unknown text");
  assert.equal((merged as { value: ValueExpression }).value._tag, "Case");
  assert.equal(top(upsert("'a'::text", "'b'::text")), "explicit text text");
  assert.equal(upsert("'a'::text", "'b'::varchar")._tag, "Case");
  // `excluded` reads what the inserted row came from.
  const read = upsert("(SELECT 'x')", "excluded.name || 'y'");
  assert.equal(read._tag, "Case");
});

test("an omitted identity or sequence column holds a sequence value of its type", () => {
  const tables = `CREATE TABLE u (d bigint GENERATED BY DEFAULT AS IDENTITY, s serial, v text);`;
  const found = flow(`${tables} INSERT INTO u (v) VALUES ('a')`);
  for (const [column, to, mayError] of [
    ["d", "bigint", false],
    ["s", "integer", true],
  ] as const) {
    const value = found.assignments.find((item) => item.column === column)!.value;
    assert.ok(value._tag === "Convert");
    assert.deepEqual(
      [value.kind, value.failure, value.from, value.to, value.mayError, value.value],
      [
        "implicit",
        "error",
        "bigint",
        to,
        mayError,
        { _tag: "Call", args: [], function: "identity", mayError: false, volatile: true },
      ],
    );
    assert.deepEqual(
      value.domain && [value.domain],
      found.domains!.targets.find((item) => item.column === column)!.accepts.values,
    );
    assert.equal(verdict(found, column), "Fits", column);
  }
  const updated = flow(`${tables} UPDATE u SET v = 'b'`);
  assert.deepEqual(
    updated.defaults,
    found.assignments.filter((item) => item.column !== "v"),
  );
});

test("a written nextval default is a sequence value too", () => {
  const found = flow(`CREATE SEQUENCE q; CREATE TABLE u (n integer, v text);
    ALTER TABLE u ALTER COLUMN n SET DEFAULT nextval('q'); INSERT INTO u (v) VALUES ('a')`);
  assert.equal(
    top(found.assignments.find((item) => item.column === "n")!.value),
    "implicit bigint integer",
  );
});

test("a NOT VALID NOT NULL is not assumed of existing rows but checks new ones (D8)", () => {
  const nullable = (sql: string) => {
    const found = lastFlow(`CREATE TABLE v (a integer); ${sql} UPDATE v SET a = a + 1;`);
    return [
      found.domains?.reads.find((item) => item.column.column === "a")?.holds.null,
      found.domains?.targets.find((item) => item.column === "a")?.accepts.nullable,
    ];
  };
  assert.deepEqual(nullable("ALTER TABLE v ADD CONSTRAINT n NOT NULL a;"), ["never", false]);
  assert.deepEqual(nullable("ALTER TABLE v ADD CONSTRAINT n NOT NULL a NOT VALID;"), [
    "maybe",
    false,
  ]);
  assert.deepEqual(
    nullable(
      "ALTER TABLE v ADD CONSTRAINT n NOT NULL a NOT VALID; ALTER TABLE v VALIDATE CONSTRAINT n;",
    ),
    ["never", false],
  );
  assert.deepEqual(nullable(""), ["maybe", true]);
});

test("a domain CHECK is a fit check on literals, and an opaque value may not fit (ADR 0057 7.3)", () => {
  const setup = `CREATE DOMAIN pos AS integer CHECK (VALUE > 0);
    CREATE DOMAIN code AS text CHECK (VALUE = 'a' OR VALUE = 'b');
    CREATE DOMAIN odd AS integer CHECK (VALUE % 2 = 1);
    CREATE DOMAIN req AS integer NOT NULL;
    CREATE DOMAIN big AS pos CHECK (VALUE < 100);
    CREATE TABLE d (id integer, p pos, c code, o odd, r req, b big, n integer, p2 pos[]);\n`;
  const into = (column: string, value: string) =>
    verdict(lastFlow(`${setup}UPDATE d SET ${column} = ${value};`), column);
  assert.equal(into("p", "-1"), "NeverFits");
  assert.equal(into("p", "0"), "NeverFits");
  assert.equal(into("p", "5"), "Fits");
  assert.equal(into("p", "n"), "MayNotFit");
  assert.equal(into("p", "NULL"), "Fits");
  assert.equal(into("c", "'a'"), "Fits");
  assert.equal(into("c", "'z'"), "NeverFits");
  assert.equal(into("c", "'a' || 'b'"), "MayNotFit");
  // A constraint that is not lowered is never proven, and never refuses.
  assert.equal(into("o", "3"), "MayNotFit");
  assert.equal(into("o", "4"), "MayNotFit");
  // The checks of a domain over a domain add up.
  assert.equal(into("b", "150"), "NeverFits");
  assert.equal(into("b", "-1"), "NeverFits");
  assert.equal(into("b", "50"), "Fits");
  // NOT NULL refuses NULL on targets only.
  assert.equal(into("r", "NULL"), "NeverFits");
  assert.equal(into("r", "n"), "MayNotFit");
  assert.equal(into("r", "1"), "Fits");
  // A column of a plain type and an array of a domain are not checked.
  assert.equal(into("n", "-1"), "Fits");
  assert.equal(into("p2", "'{-1}'"), "Fits");
  const read = lastFlow(`${setup}UPDATE d SET n = r;`).domains!.reads;
  assert.equal(read[0]!.holds.null, "maybe");
});

test("a NOT VALID domain CHECK still checks new values", () => {
  const setup = `CREATE DOMAIN pos AS integer; CREATE TABLE d (p pos);
    ALTER DOMAIN pos ADD CHECK (VALUE > 0) NOT VALID;\n`;
  assert.equal(verdict(lastFlow(`${setup}UPDATE d SET p = -1;`), "p"), "NeverFits");
  assert.equal(verdict(lastFlow(`${setup}UPDATE d SET p = 1;`), "p"), "Fits");
  const read = lastFlow(`${setup}UPDATE d SET p = p;`).domains!.reads[0]!;
  assert.equal(read.holds.values === "anything" || read.holds.null === "maybe", true);
});
