// ADR 0057 Decision 8: the syntax of `CREATE`, `ALTER` and `DROP COLLATION`, the qualified
// `COLLATE` of columns, attributes and index terms, and their replay.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DataFlow, SchemaDiffError } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { orderCollations } from "../src/model/collations.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";
import { modelOf, script, upMigration } from "./workflow.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const write = (sql: string): string => Effect.runSync(schemaDocument.encode(parse(sql)));
const failed = (sql: string): string => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.equal(result._tag, "Failure", `${sql} is refused`);
  return String((result as { failure: { message: string } }).failure.message);
};

test("CREATE COLLATION round-trips in canonical form", () => {
  const cases: readonly (readonly [string, string])[] = [
    [`CREATE COLLATION c (locale = 'C')`, `CREATE COLLATION c (LOCALE = 'C');`],
    [
      `create collation if not exists s.c (LOCALE = C)`,
      `CREATE COLLATION IF NOT EXISTS s.c (LOCALE = 'c');`,
    ],
    [
      `CREATE COLLATION c (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
      `CREATE COLLATION c (PROVIDER = 'icu', LOCALE = 'und-u-ks-level2', DETERMINISTIC = false);`,
    ],
    [
      `CREATE COLLATION c (LC_COLLATE = 'C', LC_CTYPE = 'C', RULES = '&a < g', VERSION = '1')`,
      `CREATE COLLATION c (LC_COLLATE = 'C', LC_CTYPE = 'C', RULES = '&a < g', VERSION = '1');`,
    ],
    [`CREATE COLLATION c FROM pg_catalog."POSIX"`, `CREATE COLLATION c FROM pg_catalog."POSIX";`],
    [`CREATE COLLATION IF NOT EXISTS c FROM "C"`, `CREATE COLLATION IF NOT EXISTS c FROM "C";`],
    [`ALTER COLLATION c REFRESH VERSION`, `ALTER COLLATION c REFRESH VERSION;`],
    [`ALTER COLLATION s.c RENAME TO d`, `ALTER COLLATION s.c RENAME TO d;`],
    [`ALTER COLLATION c OWNER TO current_role`, `ALTER COLLATION c OWNER TO CURRENT_ROLE;`],
    [`ALTER COLLATION c OWNER TO someone`, `ALTER COLLATION c OWNER TO someone;`],
    [`ALTER COLLATION c SET SCHEMA s`, `ALTER COLLATION c SET SCHEMA s;`],
    [`DROP COLLATION c`, `DROP COLLATION c;`],
    [`DROP COLLATION IF EXISTS a, s.b CASCADE`, `DROP COLLATION IF EXISTS a, s.b CASCADE;`],
    [`DROP COLLATION c RESTRICT`, `DROP COLLATION c;`],
  ];
  for (const [source, expected] of cases) {
    assert.equal(write(source), expected, source);
    assert.equal(write(expected), expected, expected);
  }
});

test("CREATE COLLATION refuses what PostgreSQL's grammar refuses", () => {
  assert.match(failed(`CREATE COLLATION c (what = 1)`), /collation attribute "what"/);
  assert.match(
    failed(`CREATE COLLATION c (locale = 'C', locale = 'D')`),
    /conflicting or redundant/,
  );
  assert.match(failed(`CREATE COLLATION c (deterministic = 'maybe')`), /boolean value/);
  assert.match(failed(`CREATE COLLATION c ()`), /identifier/);
  assert.match(failed(`ALTER COLLATION c`), /REFRESH VERSION, RENAME TO/);
});

test("a qualified COLLATE keeps its schema in columns, attributes and index terms", () => {
  const source = [
    `CREATE TABLE t (a text COLLATE s.c)`,
    `CREATE TYPE ty AS (a text COLLATE s.c)`,
    `CREATE INDEX i ON t (a COLLATE s.c)`,
    `ALTER TABLE t ALTER COLUMN a TYPE text COLLATE s.c`,
  ];
  for (const sql of source) {
    assert.match(write(sql), /COLLATE s\.c/, sql);
    assert.match(JSON.stringify(parse(sql)), /"collationSchema":"s"/, sql);
  }
});

// Replay (ADR 0057 Decision 8): the model, the resolver and the refusals. The native checks of the
// same facts are in `native/collations.ts`.
const toModel = (sql: string) =>
  Effect.runSync(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
const model = (sql: string): DatabaseSchema => {
  const result = toModel(sql);
  assert.ok(Result.isSuccess(result), `${sql} is accepted`);
  return result.success;
};
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = toModel(sql);
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message]);
};
const sorted = (value: DatabaseSchema) => orderCollations(value.collations ?? []);
const roundTrip = (value: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(value), (statements) => schemaDocument.encode(statements)),
  );

test("a collation is a model entry with its defaults absent", () => {
  const found = model(
    [
      `CREATE SCHEMA s`,
      `CREATE COLLATION a (locale = 'C')`,
      `CREATE COLLATION s.b (provider = icu, locale = 'und-u-ks-level2', deterministic = false, rules = '&a < b')`,
      `CREATE COLLATION c (lc_collate = 'C', lc_ctype = 'POSIX')`,
      `CREATE COLLATION d (provider = builtin, locale = 'C.UTF8')`,
    ]
      .map((item) => `${item};`)
      .join("\n"),
  );
  assert.deepEqual(
    found.collations?.map(({ definition, identity }) => [
      identity.schema,
      identity.name,
      definition,
    ]),
    [
      ["public", "a", { lcCollate: "C", lcCtype: "C" }],
      [
        "s",
        "b",
        { deterministic: false, locale: "und-u-ks-level2", provider: "icu", rules: "&a < b" },
      ],
      ["public", "c", { lcCollate: "C", lcCtype: "POSIX" }],
      ["public", "d", { locale: "C.UTF-8", provider: "builtin" }],
    ],
  );
  const written = roundTrip(found);
  assert.deepEqual(sorted(model(written)), sorted(found));
});

test("FROM copies the properties of the source at the statement", () => {
  const found = model(
    [
      `CREATE COLLATION a (provider = icu, locale = 'und', version = '1.0')`,
      `CREATE COLLATION b FROM a`,
      `CREATE COLLATION c FROM "POSIX"`,
      `CREATE COLLATION d FROM ucs_basic`,
      `CREATE COLLATION e FROM "en_US"`,
      `DROP COLLATION a`,
    ]
      .map((item) => `${item};`)
      .join("\n"),
  );
  assert.deepEqual(
    found.collations?.map(({ definition, name }) => [name, definition]),
    [
      ["b", { locale: "und", provider: "icu" }],
      ["c", { lcCollate: "POSIX", lcCtype: "POSIX" }],
      ["d", { locale: "C", provider: "builtin" }],
      ["e", { from: "en_US" }],
    ],
  );
  assert.deepEqual(sorted(model(roundTrip(found))), sorted(found));
  assert.deepEqual(refusals(`CREATE COLLATION a FROM "default";`), [
    ["IncompatibleChange", 'CREATE COLLATION public.a: collation "default" cannot be copied'],
  ]);
  assert.equal(
    refusals(`CREATE SCHEMA s; CREATE COLLATION a FROM s.nope;`)[0]?.[0],
    "UndeclaredCollation",
  );
});

test("the options PostgreSQL refuses are refused with its messages", () => {
  const cases: readonly (readonly [string, string])[] = [
    [`(provider = icu)`, 'parameter "locale" must be specified'],
    [`(provider = builtin, lc_collate = 'C')`, 'parameter "locale" must be specified'],
    [`(lc_collate = 'C')`, 'parameter "lc_ctype" must be specified'],
    [`(lc_ctype = 'C')`, 'parameter "lc_collate" must be specified'],
    [`(provider = nope, locale = 'C')`, "unrecognized collation provider: nope"],
    [`(locale = 'C', lc_ctype = 'C')`, "conflicting or redundant options"],
    [
      `(locale = 'C', rules = '&a < b')`,
      "ICU rules cannot be specified unless locale provider is ICU",
    ],
    [
      `(locale = 'C', deterministic = false)`,
      "nondeterministic collations not supported with this provider",
    ],
    [`(provider = builtin, locale = 'x')`, 'invalid locale name "x" for builtin provider'],
  ];
  for (const [options, message] of cases) {
    const [first] = refusals(`CREATE COLLATION a ${options};`);
    assert.equal(first?.[0], "IncompatibleChange", options);
    assert.equal(first?.[1], `CREATE COLLATION public.a: ${message}`, options);
  }
});

test("duplicates, IF NOT EXISTS and a missing collation", () => {
  assert.deepEqual(
    refusals(`CREATE COLLATION a (locale = 'C'); CREATE COLLATION a (locale = 'C');`),
    [
      [
        "DuplicateCollation",
        'CREATE COLLATION public.a: collation "a" for encoding "UTF8" already exists',
      ],
    ],
  );
  assert.deepEqual(
    refusals(
      `CREATE COLLATION a (provider = icu, locale = 'und'); CREATE COLLATION a (provider = icu, locale = 'und');`,
    ),
    [["DuplicateCollation", 'CREATE COLLATION public.a: collation "a" already exists']],
  );
  assert.deepEqual(refusals(`CREATE COLLATION a FROM "C"; CREATE COLLATION a FROM "C";`), [
    ["DuplicateCollation", 'CREATE COLLATION public.a: collation "a" already exists'],
  ]);
  // The same definition is skipped, a different one is reported.
  assert.equal(
    model(`CREATE COLLATION a (locale = 'C'); CREATE COLLATION IF NOT EXISTS a (locale = 'C');`)
      .collations?.length,
    1,
  );
  assert.deepEqual(
    refusals(
      `CREATE COLLATION a (locale = 'C'); CREATE COLLATION IF NOT EXISTS a (locale = 'POSIX');`,
    ).map(([code]) => code),
    ["IgnoredIfNotExists"],
  );
  assert.equal(refusals(`ALTER COLLATION a REFRESH VERSION;`)[0]?.[0], "UndeclaredCollation");
  assert.equal(refusals(`DROP COLLATION a;`)[0]?.[0], "UndeclaredCollation");
  assert.equal(model(`DROP COLLATION IF EXISTS a;`).collations, undefined);
});

test("DROP, RENAME, SET SCHEMA and OWNER TO change the model", () => {
  const found = model(
    [
      `CREATE SCHEMA s`,
      `CREATE COLLATION a (locale = 'C')`,
      `CREATE COLLATION b (locale = 'C')`,
      `CREATE COLLATION c (locale = 'C')`,
      `ALTER COLLATION a RENAME TO a2`,
      `ALTER COLLATION b SET SCHEMA s`,
      `ALTER COLLATION c OWNER TO someone`,
      `ALTER COLLATION c REFRESH VERSION`,
      `CREATE COLLATION d (locale = 'C')`,
      `ALTER COLLATION d OWNER TO current_user`,
      `CREATE COLLATION e (locale = 'C')`,
      `DROP COLLATION e`,
      `CREATE COLLATION f (locale = 'C')`,
      `DROP COLLATION IF EXISTS f, nothing CASCADE`,
    ]
      .map((item) => `${item};`)
      .join("\n"),
  );
  assert.deepEqual(
    sorted(found).map(({ definition, identity }) => [identity.schema, identity.name, definition]),
    [
      ["public", "a2", { lcCollate: "C", lcCtype: "C" }],
      ["public", "c", { lcCollate: "C", lcCtype: "C", owner: "someone" }],
      ["public", "d", { lcCollate: "C", lcCtype: "C" }],
      ["s", "b", { lcCollate: "C", lcCtype: "C" }],
    ],
  );
  assert.deepEqual(sorted(model(roundTrip(found))), sorted(found));
  assert.deepEqual(
    refusals(
      `CREATE COLLATION a (locale = 'C'); CREATE COLLATION b (locale = 'C'); ALTER COLLATION a RENAME TO b;`,
    ),
    [
      [
        "DuplicateCollation",
        'ALTER COLLATION public.a: collation "b" for encoding "UTF8" already exists in schema "public"',
      ],
    ],
  );
  assert.equal(
    refusals(`CREATE COLLATION a (locale = 'C'); ALTER COLLATION a SET SCHEMA nope;`)[0]?.[0],
    "UndeclaredNamespace",
  );
});

test("a collation in use cannot be dropped, renamed or moved", () => {
  const prefix = `CREATE SCHEMA s; CREATE COLLATION a (locale = 'C'); CREATE COLLATION s.b (locale = 'C');`;
  const users = [
    `CREATE TABLE t (x text COLLATE a)`,
    `CREATE TABLE t (x text COLLATE public.a)`,
    `CREATE TABLE t (x text); CREATE INDEX i ON t (x COLLATE a)`,
    `CREATE TYPE ty AS (x text COLLATE a)`,
    `CREATE TABLE t (x text CHECK (x COLLATE a > 'a'))`,
  ];
  for (const user of users) {
    for (const statement of [
      `DROP COLLATION a`,
      `DROP COLLATION a CASCADE`,
      `ALTER COLLATION a RENAME TO z`,
      `ALTER COLLATION a SET SCHEMA s`,
    ]) {
      assert.equal(
        refusals(`${prefix} ${user}; ${statement};`)[0]?.[0],
        "DependentObject",
        `${user}; ${statement}`,
      );
    }
  }
  assert.equal(
    refusals(`${prefix} CREATE TABLE t (x text COLLATE s.b); DROP COLLATION s.b;`)[0]?.[0],
    "DependentObject",
  );
  // Another collation of the name, or one that is predefined, is not a user.
  model(`${prefix} CREATE TABLE t (x text COLLATE "C", y text COLLATE s.b); DROP COLLATION a;`);
  model(`${prefix} CREATE TABLE t (x text COLLATE s.b); DROP COLLATION a;`);
  assert.equal(refusals(`DROP COLLATION a; ${prefix}`)[0]?.[0], "UndeclaredCollation");
});

test("a COLLATE name resolves to a declared, a predefined or a host collation", () => {
  const tables = (collation: string) =>
    `CREATE SCHEMA s; CREATE TABLE t (x text COLLATE ${collation});`;
  // Predefined, host, and unqualified or pg_catalog names are not checked.
  for (const name of [
    `"default"`,
    `"C"`,
    `"POSIX"`,
    `ucs_basic`,
    `unicode`,
    `pg_c_utf8`,
    `pg_unicode_fast`,
    `"en_US"`,
    `pg_catalog."en_US"`,
    `pg_catalog."C"`,
    `other."c"`,
  ]) {
    model(tables(name));
  }
  // Declared, with the schema as written.
  const found = model(
    `CREATE SCHEMA s; CREATE COLLATION s.c (locale = 'C'); CREATE COLLATION d (locale = 'C'); CREATE TABLE t (x text COLLATE s.c, y text COLLATE d, z text COLLATE public.d);`,
  );
  assert.deepEqual(
    found.tables[0]?.columns.map((column) => column.constraints[0]?.properties),
    [
      { collation: "c", collationSchema: "s" },
      { collation: "d" },
      { collation: "d", collationSchema: "public" },
    ],
  );
  assert.match(roundTrip(found), /COLLATE s\.c/);
  // A name qualified with a managed schema must be declared; so must one declared later.
  const missing = refusals(tables(`s.nope`));
  assert.deepEqual(missing, [
    ["UndeclaredCollation", 'Column x: collation "s.nope" for encoding "UTF8" does not exist'],
  ]);
  assert.equal(
    refusals(
      `CREATE SCHEMA s; CREATE TABLE t (x text COLLATE s.c); CREATE COLLATION s.c (locale = 'C');`,
    )[0]?.[0],
    "UndeclaredCollation",
  );
  assert.equal(
    refusals(`CREATE SCHEMA s; CREATE TYPE ty AS (x text COLLATE s.nope);`)[0]?.[0],
    "UndeclaredCollation",
  );
  assert.equal(
    refusals(
      `CREATE SCHEMA s; CREATE TABLE t (x text); CREATE INDEX i ON t (x COLLATE s.nope);`,
    )[0]?.[0],
    "UndeclaredCollation",
  );
  assert.equal(
    refusals(`CREATE SCHEMA s; CREATE TABLE t (x text CHECK (x COLLATE s.nope > 'a'));`)[0]?.[0],
    "UndeclaredCollation",
  );
  assert.equal(
    refusals(
      `CREATE SCHEMA s; CREATE TABLE t (x text); ALTER TABLE t ALTER COLUMN x TYPE text COLLATE s.nope;`,
    )[0]?.[0],
    "UndeclaredCollation",
  );
  // A schema that no statement declares is not managed: the name is a host name.
  model(`CREATE TABLE t (x text COLLATE nosuch.c);`);
});

test("COLLATE on a type that takes no collation is InvalidDataType", () => {
  const message = (type: string) => `collations are not supported by type ${type}`;
  assert.deepEqual(refusals(`CREATE TABLE t (x integer COLLATE "C");`), [
    ["InvalidDataType", `Column x: ${message("integer")}`],
  ]);
  assert.deepEqual(refusals(`CREATE TABLE t (x numeric(10, 2) COLLATE "C");`), [
    ["InvalidDataType", `Column x: ${message("numeric")}`],
  ]);
  assert.equal(refusals(`CREATE TYPE ty AS (x boolean COLLATE "C");`)[0]?.[0], "InvalidDataType");
  assert.equal(
    refusals(
      `CREATE TABLE t (x integer); ALTER TABLE t ALTER COLUMN x TYPE bigint COLLATE "C";`,
    )[0]?.[0],
    "InvalidDataType",
  );
  assert.equal(
    refusals(`CREATE TABLE t (x integer); CREATE INDEX i ON t (x COLLATE "C");`)[0]?.[0],
    "InvalidDataType",
  );
  assert.equal(refusals(`CREATE TABLE t (x integer[] COLLATE "C");`)[0]?.[0], "InvalidDataType");
  // Text, character types, name and arrays of them take one.
  model(
    `CREATE TABLE t (a text COLLATE "C", b varchar(3) COLLATE "C", c char(2) COLLATE "C", d text[] COLLATE "C");`,
  );
});

test("a comparison under a declared collation stays an OpaqueCondition", () => {
  const structure = `CREATE SCHEMA s; CREATE COLLATION s."C" (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
    CREATE TABLE t (id integer PRIMARY KEY, a text COLLATE s."C", b text COLLATE "C", c text COLLATE pg_catalog."C", d text);`;
  const condition = (where: string) => {
    const flow = Effect.runSync(
      Effect.flatMap(dialect.parse(`${structure} DELETE FROM t WHERE ${where};`), (ast) =>
        dialect.toDataFlow!(ast),
      ),
    ).at(-1) as DataFlow;
    const { shape } = flow.rows as { shape: { _tag: string; condition?: { _tag: string } } };
    assert.equal(shape._tag, "Filtered", where);
    return shape.condition?._tag;
  };
  // A declared collation named like a byte-for-byte one is not one.
  assert.equal(condition(`a = 'x'`), "OpaqueCondition");
  assert.equal(condition(`d = 'x' COLLATE s."C"`), "OpaqueCondition");
  assert.equal(condition(`b = 'x'`), "Compare");
  assert.equal(condition(`c = 'x'`), "Compare");
});

// ADR 0057 Decision 8.5: diff and generate.
const upScript = (beforeSql: string, afterSql: string): string => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return Effect.runSync(script(upMigration(before, after), before, after));
};

test("collations are created before the tables and dropped after them, down included", () => {
  const collation = `CREATE COLLATION c (lc_collate = 'C', lc_ctype = 'C')`;
  const before = `CREATE TABLE t (a integer)`;
  const after = `${collation}; CREATE TABLE t (a integer, b text COLLATE c)`;
  const up = upScript(before, after);
  assert.ok(up.indexOf("CREATE COLLATION public.c") < up.indexOf("ADD COLUMN b"), up);
  const down = upScript(after, before);
  assert.ok(down.indexOf("DROP COLUMN b") < down.indexOf("DROP COLLATION public.c"), down);
});

test("a collation that nothing uses is recreated for a changed property", () => {
  const sql = (locale: string) => `CREATE COLLATION c (provider = icu, locale = '${locale}')`;
  const up = upScript(sql("und"), sql("en-US"));
  assert.match(
    up,
    /DROP COLLATION public\.c;\nCREATE COLLATION public\.c \(PROVIDER = 'icu', LOCALE = 'en-US'\);/,
  );
});

test("a changed owner is written with ALTER COLLATION", () => {
  const collation = `CREATE COLLATION c (lc_collate = 'C', lc_ctype = 'C')`;
  const up = upScript(collation, `${collation}; ALTER COLLATION c OWNER TO app`);
  assert.match(up, /ALTER COLLATION public\.c OWNER TO app;/);
  assert.doesNotMatch(up, /DROP COLLATION/);
  const down = upScript(`${collation}; ALTER COLLATION c OWNER TO app`, collation);
  assert.match(down, /ALTER COLLATION public\.c OWNER TO CURRENT_USER;/);
});

test("a changed property of a collation in use is refused, naming collation and property", () => {
  const sql = (locale: string) =>
    `CREATE COLLATION c (provider = icu, locale = '${locale}'); CREATE TABLE t (a text COLLATE c)`;
  const before = modelOf(sql("und"));
  const after = modelOf(sql("en-US"));
  const result = Effect.runSync(Effect.result(script(upMigration(before, after), before, after)));
  assert.equal(result._tag, "Failure");
  const { failure } = result as unknown as {
    failure: { diagnostics: readonly { code: string; message: string }[] };
  };
  assert.equal(failure.diagnostics[0]?.code, "UnsupportedCollationChange");
  assert.match(failure.diagnostics[0]!.message, /Collation public\.c changes its locale/);
  assert.match(failure.diagnostics[0]!.message, /table public\.t/);
});

test("a domain or a range type that uses a collation keeps it from a drop, rename or move", () => {
  const prefix = `CREATE SCHEMA s; CREATE COLLATION c (locale = 'C'); CREATE COLLATION s.q (locale = 'C');`;
  const cases: readonly [string, string, string][] = [
    [`CREATE DOMAIN d text COLLATE c`, `DROP COLLATION c`, "domain public.d"],
    [`CREATE DOMAIN d text COLLATE c`, `ALTER COLLATION c RENAME TO z`, "domain public.d"],
    [`CREATE DOMAIN d text COLLATE s.q`, `DROP COLLATION s.q`, "domain public.d"],
    [`CREATE DOMAIN d text CHECK (VALUE COLLATE c > 'a')`, `DROP COLLATION c`, "domain public.d"],
    [`CREATE TYPE r AS RANGE (subtype = text, collation = c)`, `DROP COLLATION c`, "type public.r"],
    [
      `CREATE TYPE r AS RANGE (subtype = text, collation = c)`,
      `ALTER COLLATION c SET SCHEMA s`,
      "type public.r",
    ],
    [
      `CREATE TYPE r AS RANGE (subtype = text, collation = s.q)`,
      `DROP COLLATION s.q`,
      "type public.r",
    ],
  ];
  for (const [user, statement, place] of cases) {
    const found = refusals(`${prefix} ${user}; ${statement};`)[0];
    assert.equal(found?.[0], "DependentObject", `${user}; ${statement}`);
    assert.ok(found?.[1].includes(place), found?.[1]);
  }
  // Another collation of the name is not a user.
  model(`${prefix} CREATE DOMAIN d text COLLATE s.q; DROP COLLATION c;`);
});

test("a changed property of a collation that only a domain or a range uses is refused", () => {
  for (const user of [
    `CREATE DOMAIN d text COLLATE c`,
    `CREATE TYPE r AS RANGE (subtype = text, collation = c)`,
  ]) {
    const sql = (locale: string) =>
      `CREATE COLLATION c (provider = icu, locale = '${locale}'); ${user}`;
    const before = modelOf(sql("und"));
    const after = modelOf(sql("en-US"));
    const result = Effect.runSync(Effect.result(script(upMigration(before, after), before, after)));
    assert.equal(result._tag, "Failure", user);
    const { failure } = result as unknown as {
      failure: { diagnostics: readonly { code: string; message: string }[] };
    };
    assert.equal(failure.diagnostics[0]?.code, "UnsupportedCollationChange");
    assert.match(failure.diagnostics[0]!.message, /(domain public\.d|type public\.r) uses it/);
  }
});

// PGE-10-3: review fixes.
const alterColumn = (up: string): string =>
  up.split("\n").find((line) => line.includes("ALTER COLUMN")) ?? up;

test("a column collation keeps its schema in ALTER COLUMN TYPE", () => {
  const collation = (schema: string) =>
    `CREATE SCHEMA ${schema}; CREATE COLLATION ${schema}.c (lc_collate = 'C', lc_ctype = 'C');`;
  const base = `${collation("s1")} ${collation("s2")}`;
  const plain = upScript(
    `${base} CREATE TABLE t (a text)`,
    `${base} CREATE TABLE t (a text COLLATE s1.c)`,
  );
  assert.match(alterColumn(plain), /ALTER COLUMN a TYPE TEXT COLLATE s1\.c/);
  const moved = upScript(
    `${base} CREATE TABLE t (a text COLLATE s1.c)`,
    `${base} CREATE TABLE t (a text COLLATE s2.c)`,
  );
  assert.match(alterColumn(moved), /ALTER COLUMN a TYPE TEXT COLLATE s2\.c/);
});

test("a host source is stored whole and written back as written", () => {
  for (const source of [`"de_DE.utf8"`, `pg_catalog."en_US.utf8"`]) {
    const sql = `CREATE COLLATION g FROM ${source}`;
    const found = model(sql);
    assert.equal(roundTrip(found).trim(), `CREATE COLLATION public.g FROM ${source};`);
    const up = upScript(`CREATE TABLE t (a integer)`, `${sql}; CREATE TABLE t (a integer)`);
    assert.ok(up.includes(`CREATE COLLATION public.g FROM ${source};`), up);
  }
});

test("an opted-in index that uses a dropped collation is dropped inside the transaction", () => {
  const collation = `CREATE COLLATION c (lc_collate = 'C', lc_ctype = 'C');`;
  const table = `CREATE TABLE t (a text)`;
  const up = upScript(
    `${collation} ${table}; CREATE INDEX CONCURRENTLY i ON t (a COLLATE c);`,
    table,
  );
  const commit = up.indexOf("COMMIT;");
  assert.ok(up.indexOf("DROP INDEX public.i") < up.indexOf("DROP COLLATION public.c"), up);
  assert.ok(up.indexOf("DROP COLLATION public.c") < commit, up);
  assert.match(
    up,
    /WARNING: .*index public\.t\.i.*the migration drops collation public\.c, which it uses/,
  );
});
