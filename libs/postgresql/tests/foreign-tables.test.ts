// ADR 0073 Decisions 9.1, 9.2 and 10: `CREATE | DROP FOREIGN TABLE` and `IMPORT FOREIGN SCHEMA`.
// The engine's messages for the same statements are checked in `native/foreign-tables.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { schemaDependencies } from "../src/schema-dependencies.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const write = (value: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(value), (statements) => schemaDocument.encode(statements)),
  );

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isFailure(result)
    ? (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message])
    : [];
};

const accepted = (sql: string) => assert.deepEqual(refusals(sql), [], sql);
const refused = (sql: string, code: string, text: string) => {
  const [first, ...rest] = refusals(sql);
  assert.ok(first !== undefined, `${sql} is refused`);
  assert.equal(rest.length, 0, `${sql}: ${JSON.stringify(rest)}`);
  assert.equal(first[0], code, sql);
  assert.ok(first[1].includes(text), `${sql}: ${first[1]}`);
};

const server = "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;";
const partitioned = `${server} CREATE TABLE p (a int, b text) PARTITION BY LIST (a);`;

test("every foreign table statement parses and is written back", () => {
  for (const sql of [
    "CREATE FOREIGN TABLE ft () SERVER s",
    "CREATE FOREIGN TABLE IF NOT EXISTS public.ft () SERVER s OPTIONS (a '1', b '2')",
    "CREATE FOREIGN TABLE ft () INHERITS (p, q.r) SERVER s",
    "CREATE FOREIGN TABLE ft PARTITION OF p FOR VALUES IN (1, 2) SERVER s",
    "CREATE FOREIGN TABLE ft PARTITION OF p DEFAULT SERVER s OPTIONS (a '1')",
    "CREATE FOREIGN TABLE ft PARTITION OF p FOR VALUES FROM (1) TO (10) SERVER s",
    "CREATE FOREIGN TABLE ft PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 0) SERVER s",
    "DROP FOREIGN TABLE ft",
    "DROP FOREIGN TABLE IF EXISTS ft, s.ft2 CASCADE",
    "IMPORT FOREIGN SCHEMA r FROM SERVER s INTO l",
    "IMPORT FOREIGN SCHEMA r LIMIT TO (a, b) FROM SERVER s INTO l",
    "IMPORT FOREIGN SCHEMA r EXCEPT (a) FROM SERVER s INTO l OPTIONS (x 'y', z 'w')",
  ]) {
    assert.equal(format(sql), `${sql};`, sql);
  }
  // Columns carry `OPTIONS` before `COLLATE`, constraints are those of `CREATE TABLE`.
  assert.equal(
    format(
      `CREATE FOREIGN TABLE ft (a int OPTIONS (c 'x', d 'y') NOT NULL, b text COLLATE "C" CHECK (b <> '') NO INHERIT, CONSTRAINT k CHECK (a > 0) NOT ENFORCED, NOT NULL b, c int GENERATED ALWAYS AS (a * 2) STORED, LIKE src INCLUDING ALL) SERVER s`,
    ),
    `CREATE FOREIGN TABLE ft (
  a INTEGER OPTIONS (c 'x', d 'y') NOT NULL,
  b TEXT COLLATE "C" CHECK (b <> '') NO INHERIT,
  CONSTRAINT k CHECK (a > 0) NOT ENFORCED,
  NOT NULL b,
  c INTEGER GENERATED ALWAYS AS (a * 2) STORED,
  LIKE src INCLUDING ALL
) SERVER s;`,
  );
  assert.equal(
    format(
      "CREATE FOREIGN TABLE ft PARTITION OF p (b WITH OPTIONS NOT NULL) FOR VALUES IN (1) SERVER s",
    ),
    `CREATE FOREIGN TABLE ft PARTITION OF p (
  b WITH OPTIONS NOT NULL
) FOR VALUES IN (1) SERVER s;`,
  );
  // `RESTRICT` is the default and is not kept.
  assert.equal(format("DROP FOREIGN TABLE ft RESTRICT"), "DROP FOREIGN TABLE ft;");
});

test("forms PostgreSQL does not read are parse errors", () => {
  for (const sql of [
    "CREATE FOREIGN TABLE ft (a int) PARTITION BY LIST (a) SERVER s",
    "CREATE FOREIGN TABLE ft (a int)",
    "CREATE FOREIGN TABLE ft (a int) SERVER s OPTIONS ()",
    "CREATE FOREIGN TABLE ft (a int OPTIONS ()) SERVER s",
    "CREATE FOREIGN TABLE ft PARTITION OF p SERVER s",
    "CREATE TABLE ft (a int OPTIONS (x 'y'))",
    "DROP FOREIGN TABLE",
    "IMPORT FOREIGN SCHEMA r",
    "IMPORT FOREIGN SCHEMA r FROM SERVER s",
    "IMPORT FOREIGN SCHEMA r LIMIT TO () FROM SERVER s INTO l",
    "IMPORT FOREIGN SCHEMA r LIMIT TO (a) EXCEPT (b) FROM SERVER s INTO l",
  ]) {
    assert.throws(() => parse(sql), sql);
  }
});

test("keys and exclusion constraints parse and are refused as PostgreSQL refuses them", () => {
  for (const [columns, text] of [
    ["a int PRIMARY KEY", "primary key constraints are not supported on foreign tables"],
    ["a int, PRIMARY KEY (a)", "primary key constraints are not supported on foreign tables"],
    ["a int UNIQUE", "unique constraints are not supported on foreign tables"],
    ["a int, UNIQUE (a)", "unique constraints are not supported on foreign tables"],
    ["a int REFERENCES t", "foreign key constraints are not supported on foreign tables"],
    [
      "a int, FOREIGN KEY (a) REFERENCES t",
      "foreign key constraints are not supported on foreign tables",
    ],
    ["a int, EXCLUDE (a WITH =)", "exclusion constraints are not supported on foreign tables"],
  ] as const) {
    refused(
      `${server} CREATE TABLE t (a int PRIMARY KEY); CREATE FOREIGN TABLE ft (${columns}) SERVER s`,
      "IncompatibleChange",
      text,
    );
  }
});

test("a foreign table is a table of the model with its server and options", () => {
  const value = model(
    `${server} CREATE FOREIGN TABLE ft (a int OPTIONS (c 'x') NOT NULL, b text COLLATE "C") SERVER s OPTIONS (o '1', p '2')`,
  );
  const [table] = value.tables;
  assert.deepEqual(table!.options, {
    "postgresql:options": [
      { name: "o", value: "1" },
      { name: "p", value: "2" },
    ],
    "postgresql:server": { name: "s" },
  });
  assert.deepEqual(table!.columns[0]!.constraints[0], {
    kind: "FdwOptions",
    properties: { options: [{ name: "c", value: "x" }] },
  });
  // No options: the key is absent.
  assert.deepEqual(model(`${server} CREATE FOREIGN TABLE ft (a int) SERVER s`).tables[0]!.options, {
    "postgresql:server": { name: "s" },
  });
});

test("replay checks the server, the name and the options", () => {
  accepted(`${server} CREATE FOREIGN TABLE ft (a int) SERVER s`);
  refused(
    "CREATE FOREIGN TABLE ft (a int) SERVER nosuch",
    "UndeclaredServer",
    'server "nosuch" does not exist',
  );
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE FOREIGN TABLE ft (a int) SERVER s`,
    "RelationNameCollision",
    "declared twice",
  );
  refused(
    `${server} CREATE TABLE ft (a int); CREATE FOREIGN TABLE ft (a int) SERVER s`,
    "RelationNameCollision",
    "declared twice",
  );
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s OPTIONS (x '1', x '2')`,
    "IncompatibleChange",
    'option "x" provided more than once',
  );
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int OPTIONS (x '1', x '2')) SERVER s`,
    "IncompatibleChange",
    'option "x" provided more than once',
  );
  // IF NOT EXISTS over the same table is skipped, over another one it is not.
  accepted(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE FOREIGN TABLE IF NOT EXISTS ft (a int) SERVER s`,
  );
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE FOREIGN TABLE IF NOT EXISTS ft (a int) SERVER s OPTIONS (x '1')`,
    "IgnoredIfNotExists",
    "differs from the existing relation",
  );
  // PostgreSQL skips IF NOT EXISTS before it reads the elements: no key refusal, the difference is reported.
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE FOREIGN TABLE IF NOT EXISTS ft (a int PRIMARY KEY) SERVER s`,
    "IgnoredIfNotExists",
    "differs from the existing relation",
  );
});

test("inheritance, partitions and LIKE", () => {
  accepted(`${server} CREATE TABLE t (a int); CREATE FOREIGN TABLE ft () INHERITS (t) SERVER s`);
  accepted(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE TABLE c () INHERITS (ft); DROP TABLE c; DROP FOREIGN TABLE ft`,
  );
  accepted(`${partitioned} CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s`);
  accepted(
    `${partitioned} CREATE INDEX ON p (a); CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s; CREATE INDEX ON p (b)`,
  );
  // The indexes of the parent are not built on a foreign partition, nor those a LIKE copies.
  const withIndex = model(
    `${partitioned} CREATE INDEX pi ON p (a); CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s`,
  );
  assert.equal(withIndex.tables.find((item) => item.name === "fp")!.indexes, undefined);
  const like = model(
    `${server} CREATE TABLE t (a int PRIMARY KEY); CREATE FOREIGN TABLE ft (LIKE t INCLUDING ALL) SERVER s`,
  );
  assert.equal(like.tables.find((item) => item.name === "ft")!.indexes, undefined);
  refused(
    `${server} CREATE FOREIGN TABLE ft () INHERITS (nosuch) SERVER s`,
    "UndeclaredTable",
    "nosuch",
  );
  // A foreign table cannot be partitioned.
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE FOREIGN TABLE g PARTITION OF ft FOR VALUES IN (1) SERVER s`,
    "WrongObjectKind",
    "is not partitioned",
  );
});

test("indexes and unique keys with foreign partitions are refused", () => {
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE INDEX ON ft (a)`,
    "WrongObjectKind",
    'cannot create index on relation "ft"',
  );
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE UNIQUE INDEX ON ft (a)`,
    "WrongObjectKind",
    'cannot create index on relation "ft"',
  );
  refused(
    `${partitioned} CREATE UNIQUE INDEX ON p (a); CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s`,
    "WrongObjectKind",
    'cannot create foreign partition of partitioned table "p". Table "p" contains indexes that are unique.',
  );
  refused(
    `${server} CREATE TABLE p (a int PRIMARY KEY) PARTITION BY LIST (a); CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s`,
    "WrongObjectKind",
    'cannot create foreign partition of partitioned table "p"',
  );
  refused(
    `${partitioned} CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s; CREATE UNIQUE INDEX ON p (a)`,
    "WrongObjectKind",
    'cannot create unique index on partitioned table "p". Table "p" contains partitions that are foreign tables.',
  );
  refused(
    `${partitioned} CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s; ALTER TABLE p ADD PRIMARY KEY (a)`,
    "WrongObjectKind",
    'cannot create unique index on partitioned table "p"',
  );
});

test("ATTACH PARTITION of a foreign table refuses the unique indexes and keys of the parent", () => {
  const attach = `ALTER TABLE p ATTACH PARTITION ft FOR VALUES IN (1)`;
  // The foreign table has every column of the parent (a partition takes all of them).
  const foreign = `CREATE FOREIGN TABLE ft (a int, b text) SERVER s`;
  const single = `CREATE FOREIGN TABLE ft (a int) SERVER s`;
  refused(
    `${partitioned} CREATE UNIQUE INDEX ON p (a); ${foreign}; ${attach}`,
    "WrongObjectKind",
    'cannot attach foreign table "ft" as partition of partitioned table "p". Partitioned table "p" contains unique indexes.',
  );
  refused(
    `${server} CREATE TABLE p (a int PRIMARY KEY) PARTITION BY LIST (a); CREATE FOREIGN TABLE ft (a int NOT NULL) SERVER s; ${attach}`,
    "WrongObjectKind",
    'cannot attach foreign table "ft" as partition of partitioned table "p". Partitioned table "p" contains unique indexes.',
  );
  refused(
    `${server} CREATE TABLE p (a int, CONSTRAINT pu UNIQUE (a)) PARTITION BY LIST (a); ${single}; ${attach}`,
    "WrongObjectKind",
    'cannot attach foreign table "ft" as partition of partitioned table "p". Partitioned table "p" contains unique indexes.',
  );
  refused(
    `${server} CREATE TABLE r (a int PRIMARY KEY); CREATE TABLE p (a int) PARTITION BY LIST (a); ALTER TABLE p ADD FOREIGN KEY (a) REFERENCES r (a); ${single}; ${attach}`,
    "WrongObjectKind",
    "foreign key constraints are not supported on foreign tables",
  );
  accepted(`${partitioned} ${foreign}; ${attach}`);
  accepted(`${partitioned} CREATE INDEX ON p (a); ${foreign}; ${attach}`);
});

test("a foreign table is dropped as one", () => {
  accepted(`${server} CREATE FOREIGN TABLE ft (a int) SERVER s; DROP FOREIGN TABLE ft`);
  accepted(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE FOREIGN TABLE g (a int) SERVER s; DROP FOREIGN TABLE IF EXISTS ft, g, nosuch`,
  );
  const hint = "Use DROP FOREIGN TABLE to remove a foreign table.";
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; DROP TABLE ft`,
    "WrongObjectKind",
    `"ft" is not a table. ${hint}`,
  );
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; DROP TABLE IF EXISTS ft`,
    "WrongObjectKind",
    `"ft" is not a table. ${hint}`,
  );
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; DROP VIEW ft`,
    "WrongObjectKind",
    `"ft" is not a view. ${hint}`,
  );
  refused(
    `${server} CREATE TABLE t (a int); DROP FOREIGN TABLE t`,
    "WrongObjectKind",
    '"t" is not a foreign table. Use DROP TABLE to remove a table.',
  );
  refused(
    `${server} CREATE TABLE t (a int); DROP FOREIGN TABLE IF EXISTS t`,
    "WrongObjectKind",
    '"t" is not a foreign table',
  );
  refused(
    `${server} DROP FOREIGN TABLE nosuch`,
    "UndeclaredTable",
    "foreign table public.nosuch is not declared",
  );
  // RESTRICT and CASCADE, with the dependents PostgreSQL lists.
  const reader = `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE VIEW v AS SELECT a FROM ft;`;
  refused(
    `${reader} DROP FOREIGN TABLE ft`,
    "DependentObject",
    "view public.v depends on foreign table public.ft",
  );
  accepted(`${reader} DROP FOREIGN TABLE ft CASCADE`);
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE FOREIGN TABLE g () INHERITS (ft) SERVER s; DROP FOREIGN TABLE ft`,
    "DependentObject",
    "foreign table public.g depends on foreign table public.ft",
  );
  assert.deepEqual(model(`${reader} DROP FOREIGN TABLE ft CASCADE`).tables, []);
});

test("DROP SERVER and DROP FOREIGN DATA WRAPPER meet the foreign tables on them", () => {
  const withTable = `${server} CREATE FOREIGN TABLE ft (a int) SERVER s;`;
  refused(`${withTable} DROP SERVER s`, "DependentObject", "foreign table ft depends on server s");
  refused(
    `${withTable} DROP FOREIGN DATA WRAPPER w`,
    "DependentObject",
    "server s depends on foreign-data wrapper w",
  );
  const reader = `${withTable} CREATE VIEW v AS SELECT a FROM ft;`;
  for (const sql of [
    `${reader} DROP SERVER s CASCADE`,
    `${reader} DROP FOREIGN DATA WRAPPER w CASCADE`,
  ]) {
    const value = model(sql);
    assert.deepEqual(value.tables, [], sql);
    assert.deepEqual(value.views ?? [], [], sql);
  }
  // Only the foreign tables of the dropped server go.
  const two = `${server} CREATE SERVER s2 FOREIGN DATA WRAPPER w; CREATE FOREIGN TABLE ft (a int) SERVER s; CREATE FOREIGN TABLE g (a int) SERVER s2; CREATE TABLE t (a int);`;
  assert.deepEqual(
    model(`${two} DROP SERVER s CASCADE`).tables.map((item) => item.name),
    ["g", "t"],
  );
});

test("a renamed server is followed by its foreign tables", () => {
  const value = model(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s OPTIONS (o '1'); ALTER SERVER s RENAME TO s2; CREATE FOREIGN TABLE g (a int) SERVER s2`,
  );
  assert.deepEqual(
    value.tables.map((item) => item.options?.["postgresql:server"]),
    [{ name: "s2" }, { name: "s2" }],
  );
  assert.deepEqual(value.tables[0]!.options?.["postgresql:options"], [{ name: "o", value: "1" }]);
  refused(
    `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; ALTER SERVER s RENAME TO s2; DROP SERVER s2`,
    "DependentObject",
    "foreign table ft depends on server s2",
  );
});

test("IMPORT FOREIGN SCHEMA checks its names, then is refused in every form", () => {
  const forms = [
    "IMPORT FOREIGN SCHEMA r FROM SERVER s INTO public",
    "IMPORT FOREIGN SCHEMA r LIMIT TO (a) FROM SERVER s INTO public",
    "IMPORT FOREIGN SCHEMA r LIMIT TO (a, b) FROM SERVER s INTO public",
    "IMPORT FOREIGN SCHEMA r EXCEPT (a) FROM SERVER s INTO public",
    "IMPORT FOREIGN SCHEMA r FROM SERVER s INTO public OPTIONS (import_default 'true')",
    "IMPORT FOREIGN SCHEMA r EXCEPT (a) FROM SERVER s INTO public OPTIONS (x 'y', z 'w')",
  ];
  for (const form of forms) {
    refused(
      `${server} ${form}`,
      "OpaqueStatement",
      "write `CREATE FOREIGN TABLE` for each table instead",
    );
    refused(`${form}`, "UndeclaredServer", 'server "s" does not exist');
    refused(
      `${server} ${form.replace("INTO public", "INTO nosch")}`,
      "UndeclaredNamespace",
      'schema "nosch" does not exist',
    );
  }
});

test("a foreign table is written back, after its server, and read again", () => {
  for (const sql of [
    `${server} CREATE FOREIGN TABLE ft (a int OPTIONS (c 'x') NOT NULL, b text COLLATE "C" DEFAULT 'x', CONSTRAINT k CHECK (a > 0)) SERVER s OPTIONS (o '1')`,
    `${server} CREATE TABLE t (a int); CREATE FOREIGN TABLE ft (b int) INHERITS (t) SERVER s`,
    `${partitioned} CREATE FOREIGN TABLE fp PARTITION OF p (b NOT NULL) FOR VALUES IN (1) SERVER s OPTIONS (o '1')`,
    `${server} CREATE TABLE t (a int); CREATE FOREIGN TABLE ft (LIKE t) SERVER s`,
  ]) {
    const value = model(sql);
    const written = write(value);
    assert.match(written, /CREATE FOREIGN TABLE/, sql);
    assert.deepEqual(model(written), value, sql);
    // The server is written before the table.
    assert.ok(written.indexOf("CREATE SERVER") < written.indexOf("CREATE FOREIGN TABLE"), sql);
  }
  // A foreign partition with column options cannot be written with CREATE yet.
  const refusedWrite = Effect.runSync(
    Effect.result(
      fromDatabaseSchema(
        model(`${partitioned} CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s`),
      ),
    ),
  );
  assert.ok(Result.isSuccess(refusedWrite));
});

test("a foreign table needs its server in schemaDependencies", () => {
  const dependencies = schemaDependencies(parse(`CREATE FOREIGN TABLE ft (a int) SERVER s`));
  assert.ok(JSON.stringify(dependencies.needs).includes("server s"), JSON.stringify(dependencies));
  const declared = schemaDependencies(parse(`${server} CREATE FOREIGN TABLE ft (a int) SERVER s`));
  assert.deepEqual(declared.needs, []);
});

// ADR 0073 Decision 9.2: `ALTER FOREIGN TABLE`. The engine's messages are checked in `native/foreign-tables.ts`.
const tableOf = (sql: string, name = "ft") => model(sql).tables.find((item) => item.name === name)!;
const withTable = `${server} CREATE FOREIGN TABLE ft (a int OPTIONS (o '1'), b text) SERVER s OPTIONS (x '1');`;
const optionsOf = (value: unknown) =>
  ((value ?? []) as readonly { name: string; value: string }[]).map(
    (item) => `${item.name}=${item.value}`,
  );
const columnOptions = (sql: string, column: string) =>
  optionsOf(
    tableOf(sql)
      .columns.find((item) => item.name === column)!
      .constraints.find((item) => item.kind === "FdwOptions")?.properties["options"],
  );

test("every ALTER FOREIGN TABLE action parses and is written back", () => {
  for (const sql of [
    "ALTER FOREIGN TABLE ft ADD COLUMN c integer",
    "ALTER FOREIGN TABLE IF EXISTS ONLY public.ft ADD COLUMN IF NOT EXISTS c integer NOT NULL DEFAULT 0",
    "ALTER FOREIGN TABLE ft ADD c integer OPTIONS (o 'x')",
    "ALTER FOREIGN TABLE ft DROP COLUMN IF EXISTS b CASCADE",
    "ALTER FOREIGN TABLE ft ALTER COLUMN a TYPE bigint",
    "ALTER FOREIGN TABLE ft ALTER a TYPE bigint USING a::bigint",
    "ALTER FOREIGN TABLE ft ALTER COLUMN a SET DEFAULT 1, ALTER COLUMN b DROP DEFAULT",
    "ALTER FOREIGN TABLE ft ALTER COLUMN a SET NOT NULL, ALTER COLUMN a DROP NOT NULL",
    "ALTER FOREIGN TABLE ft ALTER COLUMN a SET STATISTICS 100",
    "ALTER FOREIGN TABLE ft ALTER COLUMN a SET (n_distinct = 10)",
    "ALTER FOREIGN TABLE ft ALTER COLUMN a RESET (n_distinct)",
    "ALTER FOREIGN TABLE ft ALTER COLUMN b SET STORAGE PLAIN",
    "ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (ADD o 'x', SET p 'y', DROP q)",
    "ALTER FOREIGN TABLE ft ALTER a OPTIONS (ADD o 'x')",
    "ALTER FOREIGN TABLE ft ADD CONSTRAINT k CHECK (a > 0) NOT VALID",
    "ALTER FOREIGN TABLE ft VALIDATE CONSTRAINT k",
    "ALTER FOREIGN TABLE ft DROP CONSTRAINT IF EXISTS k",
    "ALTER FOREIGN TABLE ft DISABLE TRIGGER ALL",
    "ALTER FOREIGN TABLE ft ENABLE REPLICA TRIGGER t",
    "ALTER FOREIGN TABLE ft INHERIT q",
    "ALTER FOREIGN TABLE ft NO INHERIT q",
    "ALTER FOREIGN TABLE ft OWNER TO CURRENT_USER",
    "ALTER FOREIGN TABLE ft OPTIONS (ADD o 'x', SET p 'y', DROP q)",
    "ALTER FOREIGN TABLE ft RENAME COLUMN a TO z",
    "ALTER FOREIGN TABLE ft RENAME TO ft2",
    "ALTER FOREIGN TABLE ft SET SCHEMA s2",
    // Parsed, and refused by replay as the engine refuses them.
    "ALTER FOREIGN TABLE ft SET TABLESPACE ts",
    "ALTER FOREIGN TABLE ft ENABLE ROW LEVEL SECURITY",
  ]) {
    // The written form is the canonical one, whatever the case of the type.
    const written = (() => {
      try {
        return format(sql);
      } catch (error) {
        throw new Error(`${sql}: ${JSON.stringify(error)}`);
      }
    })();
    assert.equal(written.toLowerCase(), `${sql.toLowerCase()};`, sql);
    assert.equal(format(written.slice(0, -1)), written, sql);
  }
  assert.equal(
    format("alter foreign table ft * add column c int, drop b"),
    "ALTER FOREIGN TABLE ft ADD COLUMN c INTEGER, DROP b;",
  );
  // Statements of ALTER TABLE only.
  for (const sql of [
    "ALTER FOREIGN TABLE ft ATTACH PARTITION x FOR VALUES IN (1)",
    "ALTER FOREIGN TABLE ft DETACH PARTITION x",
    "ALTER FOREIGN TABLE ft RENAME CONSTRAINT a TO b",
    "ALTER FOREIGN TABLE ft RENAME TO x, DROP COLUMN a",
    "ALTER FOREIGN TABLE ft",
    "ALTER FOREIGN TABLE ft OPTIONS ()",
  ]) {
    assert.throws(() => parse(sql), sql);
  }
  // `OPTIONS` is an action of ALTER TABLE too, which replay refuses outside a foreign table.
  assert.equal(
    format("ALTER TABLE ft OPTIONS (ADD o 'x'), ALTER COLUMN a OPTIONS (DROP o)"),
    "ALTER TABLE ft OPTIONS (ADD o 'x'), ALTER COLUMN a OPTIONS (DROP o);",
  );
});

test("table and column OPTIONS: ADD, SET and DROP, one element at a time", () => {
  assert.deepEqual(
    optionsOf(
      tableOf(`${withTable} ALTER FOREIGN TABLE ft OPTIONS (ADD y '2', SET x '3')`).options?.[
        "postgresql:options"
      ],
    ),
    ["x=3", "y=2"],
  );
  // A bare option is an ADD; the list reads its own earlier elements.
  assert.deepEqual(
    optionsOf(
      tableOf(`${withTable} ALTER FOREIGN TABLE ft OPTIONS (DROP x, y '2', SET y '4')`).options?.[
        "postgresql:options"
      ],
    ),
    ["y=4"],
  );
  // The last option dropped leaves the property absent.
  assert.equal(
    tableOf(`${withTable} ALTER FOREIGN TABLE ft OPTIONS (DROP x)`).options?.["postgresql:options"],
    undefined,
  );
  assert.deepEqual(
    columnOptions(
      `${withTable} ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (SET o '2', ADD p '3')`,
      "a",
    ),
    ["o=2", "p=3"],
  );
  assert.deepEqual(
    columnOptions(
      `${withTable} ALTER FOREIGN TABLE ft ALTER COLUMN b OPTIONS (ADD o '2'), ALTER COLUMN b OPTIONS (SET o '3')`,
      "b",
    ),
    ["o=3"],
  );
  assert.deepEqual(
    columnOptions(`${withTable} ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (DROP o)`, "a"),
    [],
  );
  refused(
    `${withTable} ALTER FOREIGN TABLE ft OPTIONS (ADD x '2')`,
    "IncompatibleChange",
    'option "x" provided more than once',
  );
  refused(
    `${withTable} ALTER FOREIGN TABLE ft OPTIONS (SET y '2')`,
    "IncompatibleChange",
    'option "y" not found',
  );
  refused(
    `${withTable} ALTER FOREIGN TABLE ft OPTIONS (DROP y)`,
    "IncompatibleChange",
    'option "y" not found',
  );
  refused(
    `${withTable} ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (ADD o '2')`,
    "IncompatibleChange",
    'option "o" provided more than once',
  );
  refused(
    `${withTable} ALTER FOREIGN TABLE ft ALTER COLUMN z OPTIONS (ADD o '2')`,
    "UndeclaredColumn",
    "z",
  );
  // The statement is all or none: the refusal of the second action is the only report.
  refused(
    `${withTable} ALTER FOREIGN TABLE ft OPTIONS (ADD y '2'), ALTER COLUMN z OPTIONS (ADD o '2')`,
    "UndeclaredColumn",
    "z",
  );
});

test("several actions, IF EXISTS, ONLY and * in one ALTER FOREIGN TABLE", () => {
  const altered = tableOf(
    `${withTable} ALTER FOREIGN TABLE IF EXISTS ONLY ft ADD COLUMN c int NOT NULL, ALTER COLUMN a SET DEFAULT 5, ALTER COLUMN b TYPE varchar(5), ADD CONSTRAINT k CHECK (a > 0) NOT VALID, OPTIONS (ADD y '2')`,
  );
  assert.deepEqual(
    altered.columns.map((item) => item.name),
    ["a", "b", "c"],
  );
  assert.equal(optionsOf(altered.options?.["postgresql:options"]).join(), "x=1,y=2");
  assert.equal(altered.constraints.length, 1);
  accepted(`${withTable} ALTER FOREIGN TABLE ft * DROP COLUMN b`);
  accepted(`${withTable} ALTER FOREIGN TABLE IF EXISTS nosuch ADD COLUMN c int`);
  refused(`${withTable} ALTER FOREIGN TABLE nosuch ADD COLUMN c int`, "UndeclaredTable", "nosuch");
  // Renames and a move are foreign tables still.
  assert.ok(
    tableOf(`${withTable} ALTER FOREIGN TABLE ft RENAME TO g`, "g").options?.["postgresql:server"],
  );
  assert.deepEqual(
    tableOf(`${withTable} ALTER FOREIGN TABLE ft RENAME COLUMN a TO z`).columns.map(
      (item) => item.name,
    ),
    ["z", "b"],
  );
  assert.deepEqual(columnOptions(`${withTable} ALTER FOREIGN TABLE ft RENAME COLUMN a TO z`, "z"), [
    "o=1",
  ]);
  accepted(`${withTable} CREATE SCHEMA s2; ALTER FOREIGN TABLE ft SET SCHEMA s2`);
  // A retype converts no local data and `OWNER TO` is recorded as for a table.
  accepted(`${withTable} ALTER FOREIGN TABLE ft ALTER COLUMN a TYPE bigint, OWNER TO CURRENT_USER`);
});

test("ALTER FOREIGN TABLE refuses what PostgreSQL refuses", () => {
  const keyed = (text: string) => `${text} constraints are not supported on foreign tables`;
  refused(
    `${withTable} ALTER FOREIGN TABLE ft ADD PRIMARY KEY (a)`,
    "IncompatibleChange",
    keyed("primary key"),
  );
  refused(
    `${withTable} ALTER FOREIGN TABLE ft ADD UNIQUE (a)`,
    "IncompatibleChange",
    keyed("unique"),
  );
  refused(
    `${withTable} CREATE TABLE t (a int PRIMARY KEY); ALTER FOREIGN TABLE ft ADD FOREIGN KEY (a) REFERENCES t`,
    "IncompatibleChange",
    keyed("foreign key"),
  );
  refused(
    `${withTable} ALTER FOREIGN TABLE ft ADD EXCLUDE (a WITH =)`,
    "IncompatibleChange",
    keyed("exclusion"),
  );
  refused(
    `${withTable} ALTER FOREIGN TABLE ft ADD COLUMN c int UNIQUE`,
    "IncompatibleChange",
    keyed("unique"),
  );
  refused(
    `${withTable} ALTER TABLE ft ADD PRIMARY KEY (a)`,
    "IncompatibleChange",
    keyed("primary key"),
  );
  refused(
    `${withTable} ALTER FOREIGN TABLE ft ALTER COLUMN a TYPE bigint USING a::bigint`,
    "WrongObjectKind",
    '"ft" is not a table',
  );
  for (const [sql, word] of [
    ["SET TABLESPACE ts", "SET TABLESPACE"],
    ["SET (fillfactor = 10)", "SET"],
    ["RESET (fillfactor)", "RESET"],
    ["SET LOGGED", "SET LOGGED"],
    ["SET UNLOGGED", "SET UNLOGGED"],
    ["CLUSTER ON i", "CLUSTER ON"],
    ["SET WITHOUT CLUSTER", "SET WITHOUT CLUSTER"],
    ["REPLICA IDENTITY FULL", "REPLICA IDENTITY"],
    ["ENABLE ROW LEVEL SECURITY", "ENABLE ROW SECURITY"],
    ["DISABLE ROW LEVEL SECURITY", "DISABLE ROW SECURITY"],
    ["FORCE ROW LEVEL SECURITY", "FORCE ROW SECURITY"],
    ["NO FORCE ROW LEVEL SECURITY", "NO FORCE ROW SECURITY"],
    ["SET ACCESS METHOD heap", "SET ACCESS METHOD"],
    ["ALTER COLUMN b SET COMPRESSION pglz", "ALTER COLUMN ... SET COMPRESSION"],
    ["ENABLE RULE r", "ENABLE RULE"],
    ["ENABLE ALWAYS RULE r", "ENABLE ALWAYS RULE"],
    ["ENABLE REPLICA RULE r", "ENABLE REPLICA RULE"],
    ["DISABLE RULE r", "DISABLE RULE"],
    ["ALTER CONSTRAINT k NOT ENFORCED", "ALTER CONSTRAINT"],
    ["OF ty", "OF"],
    ["NOT OF", "NOT OF"],
  ] as const) {
    for (const head of ["ALTER FOREIGN TABLE ft", "ALTER TABLE ft"]) {
      refused(
        `${withTable} ${head} ${sql}`,
        "WrongObjectKind",
        `ALTER action ${word} cannot be performed on relation "ft". This operation is not supported for foreign tables.`,
      );
    }
  }
  refused(
    `${withTable} ALTER TABLE ft ATTACH PARTITION x FOR VALUES IN (1)`,
    "WrongObjectKind",
    'ALTER action ATTACH PARTITION cannot be performed on relation "ft"',
  );
  // The first refusal in written order wins and nothing applies.
  refused(
    `${withTable} ALTER FOREIGN TABLE ft ADD COLUMN c int, SET TABLESPACE ts`,
    "WrongObjectKind",
    "SET TABLESPACE",
  );
});

test("ALTER FOREIGN TABLE and ALTER TABLE across kinds", () => {
  const plain = `${withTable} CREATE TABLE t (a int); CREATE VIEW v AS SELECT a FROM t; CREATE SEQUENCE sq;`;
  for (const name of ["t", "v", "sq"]) {
    refused(
      `${plain} ALTER FOREIGN TABLE ${name} ADD COLUMN c int`,
      "WrongObjectKind",
      `"${name}" is not a foreign table`,
    );
    refused(
      `${plain} ALTER FOREIGN TABLE IF EXISTS ${name} OPTIONS (ADD o 'x')`,
      "WrongObjectKind",
      `"${name}" is not a foreign table`,
    );
  }
  refused(
    `${plain} ALTER FOREIGN TABLE t RENAME TO t2`,
    "WrongObjectKind",
    '"t" is not a foreign table',
  );
  refused(
    `${plain} ALTER TABLE t OPTIONS (ADD o 'x')`,
    "WrongObjectKind",
    'ALTER action OPTIONS cannot be performed on relation "t". This operation is not supported for tables.',
  );
  refused(
    `${plain} ALTER TABLE t ALTER COLUMN a OPTIONS (ADD o 'x')`,
    "WrongObjectKind",
    'ALTER action ALTER COLUMN ... OPTIONS cannot be performed on relation "t". This operation is not supported for tables.',
  );
  refused(
    `${partitioned} ALTER TABLE p OPTIONS (ADD o 'x')`,
    "WrongObjectKind",
    "not supported for partitioned tables",
  );
  // ALTER TABLE keeps working on a foreign table for what the engine runs there.
  const altered = tableOf(
    `${withTable} ALTER TABLE ft OPTIONS (ADD y '2'), ADD COLUMN c int, ALTER COLUMN a OPTIONS (SET o '9')`,
  );
  assert.deepEqual(
    altered.columns.map((item) => item.name),
    ["a", "b", "c"],
  );
  assert.deepEqual(optionsOf(altered.options?.["postgresql:options"]), ["x=1", "y=2"]);
});

test("ALTER FOREIGN TABLE is read by the other tools of the package", () => {
  const dependencies = schemaDependencies(
    parse(
      `${server} CREATE FOREIGN TABLE ft (a int) SERVER s; ALTER FOREIGN TABLE ft ADD COLUMN b int`,
    ),
  );
  assert.deepEqual(dependencies.needs, []);
});

// PostgreSQL 18.7 copies no column `OPTIONS` to a child (`attfdwoptions`, checked natively in the
// driver's `tests/foreign-tables.native.test.ts`).
test("an inheritance child does not take the OPTIONS of its parent's columns", () => {
  const sql = `${server} CREATE FOREIGN TABLE ft (a int OPTIONS (o '1')) SERVER s;
    CREATE FOREIGN TABLE g (b int) INHERITS (ft) SERVER s;`;
  assert.deepEqual(columnOptions(sql, "a"), ["o=1"]);
  const child = tableOf(sql, "g").columns.find((item) => item.name === "a")!;
  assert.equal(
    child.constraints.some((item) => item.kind === "FdwOptions"),
    false,
  );
  assert.ok(child.constraints.some((item) => item.kind === "Inherited"));
});
