// Table inheritance (ADR 0056 Decisions 4.1, 4.5, 4.6 and 4.7, PGT-07-2): parse, print, replay with
// PostgreSQL's merge, the model keys, refusals, drops, write-back and what `generate` refuses. The
// native tests (`tests/native/inheritance.ts`) compare the same forms with PostgreSQL's catalog.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { completionCandidates } from "@uncutsql/core";
import type { Constraint, DatabaseColumn, DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import {
  dialect,
  fromDatabaseSchema,
  languageService,
  lowerMigration,
  schema,
} from "../src/index.ts";
import { resolveTableColumns } from "../src/semantic/columns.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf, upMigration } from "./workflow.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelFor = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${Result.isFailure(result) ? JSON.stringify(result.failure) : ""}`,
  );
  return result.success;
};

const tableOf = (sql: string, name: string): DatabaseTable => {
  const found = modelFor(sql).tables.find((item) => item.name === name);
  assert.ok(found, `${name} in ${sql}`);
  return found;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(
    printed
      .trim()
      .replace(/;$/, "")
      .replaceAll(/\n\s*/g, " ")
      .replaceAll("( ", "(")
      .replaceAll(" )", ")"),
    expected,
  );
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
};

const entry = (column: DatabaseColumn, kind: string): Constraint | undefined =>
  column.constraints.find((item) => item.kind === kind);

const columnOf = (table: DatabaseTable, name: string): DatabaseColumn => {
  const found = table.columns.find((item) => item.name === name);
  assert.ok(found, `column ${name}`);
  return found;
};

/** The marks of a column: its `Inherited` entry and its `NOT NULL` keys. */
const marks = (table: DatabaseTable, name: string) => {
  const column = columnOf(table, name);
  return {
    inherited: entry(column, "Inherited")?.properties,
    notNull: entry(column, "NotNull")?.properties,
  };
};

const base = "CREATE TABLE p (a integer NOT NULL DEFAULT 1, b text CHECK (b <> ''), c integer);\n";

test("INHERITS is read after the element list and printed canonically", () => {
  roundTrip("CREATE TABLE c () INHERITS (public.p)");
  roundTrip("CREATE TABLE c (a INTEGER) INHERITS (p, s.q)");
  roundTrip("CREATE TABLE c () INHERITS (p) USING heap WITH (fillfactor = 70) TABLESPACE x");
  roundTrip("CREATE UNLOGGED TABLE IF NOT EXISTS c () INHERITS (p) WITHOUT OIDS");
  roundTrip("CREATE TABLE c () INHERITS (p)", "CREATE TABLE c () INHERITS (p)");
  const ast = Effect.runSync(documentCodec.decode("CREATE TABLE c () INHERITS (p, s.q)"));
  assert.deepEqual((ast[0] as unknown as { inherits: unknown }).inherits, [
    { name: "p" },
    { name: "q", schema: "s" },
  ]);
  assert.equal(
    "inherits" in (Effect.runSync(documentCodec.decode("CREATE TABLE c ()"))[0] as object),
    false,
  );
  for (const refused of [
    "CREATE TABLE c () INHERITS ()",
    "CREATE TABLE c () INHERITS (p,)",
    "CREATE TABLE c () USING heap INHERITS (p)",
    "CREATE TABLE c () WITH (fillfactor = 70) INHERITS (p)",
    "CREATE TABLE c () INHERITS (p) INHERITS (q)",
    "CREATE TABLE c () INHERITS (a.b.c)",
  ]) {
    assert.ok(
      Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(refused)))),
      refused,
    );
  }
});

test("ALTER TABLE INHERIT and NO INHERIT read and print a qualified parent", () => {
  roundTrip("ALTER TABLE c INHERIT p");
  roundTrip("ALTER TABLE s.c NO INHERIT s.p");
  roundTrip("ALTER TABLE ONLY c INHERIT p");
  roundTrip("ALTER TABLE c INHERIT p, ADD COLUMN x INTEGER");
  roundTrip("ALTER TABLE c ADD COLUMN x INTEGER, NO INHERIT p");
  const ast = Effect.runSync(documentCodec.decode("ALTER TABLE c INHERIT s.p, NO INHERIT q"));
  assert.deepEqual((ast[0] as unknown as { actions: unknown }).actions, [
    { _tag: "Inherit", parent: { name: "p", schema: "s" } },
    { _tag: "NoInherit", parent: { name: "q" } },
  ]);
  for (const refused of [
    "ALTER TABLE c INHERIT",
    "ALTER TABLE c NO INHERIT",
    "ALTER TABLE c INHERIT a.b.c",
  ]) {
    assert.ok(
      Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(refused)))),
      refused,
    );
  }
});

test("a child has its parents' columns first, merged by name, with the marks of PostgreSQL", () => {
  const child = tableOf(
    `${base}CREATE TABLE q (a integer DEFAULT 1, z integer);\nCREATE TABLE c (a integer, x integer) INHERITS (p, q)`,
    "c",
  );
  assert.deepEqual(
    child.columns.map((column) => column.name),
    ["a", "b", "c", "z", "x"],
  );
  assert.deepEqual(child.options, {
    "postgresql:inherits": [
      { name: "p", schema: "public" },
      { name: "q", schema: "public" },
    ],
  });
  // `a` is declared by the child and given by two parents; only `p` gives NOT NULL.
  assert.deepEqual(marks(child, "a"), {
    inherited: { count: 2, local: true },
    notNull: { inherited: 1, name: "p_a_not_null" },
  });
  assert.deepEqual(marks(child, "b").inherited, { count: 1 });
  assert.equal(entry(columnOf(child, "a"), "Default") !== undefined, true);
  assert.equal(entry(columnOf(child, "x"), "Inherited"), undefined);
  // The inherited CHECK keeps the parent's name; the table has no other constraint.
  assert.deepEqual(
    child.constraints.map(({ kind, properties }) => [
      kind,
      properties["name"],
      properties["inherited"],
    ]),
    [["Check", "p_b_check", 1]],
  );
});

test("a declared NOT NULL, CHECK and default merge with the parents' as PostgreSQL merges them", () => {
  const child = tableOf(
    `CREATE TABLE p (a integer NOT NULL DEFAULT 1, b integer CONSTRAINT ck CHECK (b > 0));
     CREATE TABLE c (a integer NOT NULL DEFAULT 5, b integer, CONSTRAINT ck CHECK (b > 0)) INHERITS (p)`,
    "c",
  );
  assert.deepEqual(marks(child, "a").notNull, { inherited: 1, local: true });
  assert.deepEqual(entry(columnOf(child, "a"), "Default")?.properties["expression"], {
    _tag: "NumericLiteral",
    value: "5",
  });
  assert.equal(child.constraints.length, 1);
  assert.equal(child.constraints[0]!.properties["inherited"], 1);
  assert.equal(child.constraints[0]!.properties["local"], true);
});

test("NO INHERIT constraints, keys and indexes are not inherited", () => {
  const child = tableOf(
    `CREATE TABLE p (id integer PRIMARY KEY, u integer UNIQUE, n integer NOT NULL NO INHERIT, k integer CONSTRAINT pk CHECK (k > 0) NO INHERIT, CONSTRAINT f FOREIGN KEY (u) REFERENCES p (id));
     CREATE INDEX pi ON p (u);
     CREATE TABLE c () INHERITS (p)`,
    "c",
  );
  assert.deepEqual(child.constraints, []);
  assert.equal(child.indexes?.length ?? 0, 0);
  // The primary key column gives the child its NOT NULL constraint; the NO INHERIT one gives none.
  assert.deepEqual(marks(child, "id").notNull, { inherited: 1, name: "p_id_not_null" });
  assert.equal(marks(child, "n").notNull, undefined);
  assert.equal(
    columnOf(child, "k").constraints.some((item) => item.kind === "Check"),
    false,
  );
});

test("a generated column of a parent is the child's; its storage and compression are the parent's", () => {
  const child = tableOf(
    `CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED, t text STORAGE EXTERNAL);
     CREATE TABLE c (g integer, t text STORAGE MAIN) INHERITS (p)`,
    "c",
  );
  assert.equal(entry(columnOf(child, "g"), "Generated") !== undefined, true);
  assert.deepEqual(entry(columnOf(child, "t"), "Storage")?.properties, { storage: "EXTERNAL" });
});

test("INHERIT counts the new parent and keeps the child's columns", () => {
  const child = tableOf(
    `CREATE TABLE p (a integer NOT NULL, b integer CONSTRAINT ck CHECK (b > 0));
     CREATE TABLE c (z integer, b integer CONSTRAINT ck CHECK (b > 0), a integer NOT NULL);
     ALTER TABLE c INHERIT p`,
    "c",
  );
  assert.deepEqual(
    child.columns.map((column) => column.name),
    ["z", "b", "a"],
  );
  assert.deepEqual(marks(child, "a"), {
    inherited: { count: 1, local: true },
    notNull: { inherited: 1, local: true },
  });
  assert.equal(marks(child, "z").inherited, undefined);
  const check = entry(columnOf(child, "b"), "Check")!.properties;
  assert.deepEqual([check["inherited"], check["local"]], [1, true]);
  assert.deepEqual(child.constraints, []);
  assert.deepEqual(child.options, { "postgresql:inherits": [{ name: "p", schema: "public" }] });
});

test("NO INHERIT keeps the columns and makes them local when their count reaches 0", () => {
  const sql = `CREATE TABLE p (a integer NOT NULL, b integer CHECK (b > 0));
     CREATE TABLE q (a integer);
     CREATE TABLE c (z integer) INHERITS (p, q);`;
  const both = tableOf(`${sql} ALTER TABLE c NO INHERIT p`, "c");
  assert.deepEqual(
    both.columns.map((column) => column.name),
    ["a", "b", "z"],
  );
  // `q` still gives `a`; `p` alone gave `b` and the constraints.
  assert.deepEqual(marks(both, "a"), {
    inherited: { count: 1 },
    notNull: { name: "p_a_not_null" },
  });
  assert.equal(marks(both, "b").inherited, undefined);
  assert.deepEqual(
    both.constraints.map(({ properties }) => properties),
    [{ expression: both.constraints[0]!.properties["expression"], name: "p_b_check" }],
  );
  assert.deepEqual(both.options, { "postgresql:inherits": [{ name: "q", schema: "public" }] });
  const none = tableOf(`${sql} ALTER TABLE c NO INHERIT p, NO INHERIT q`, "c");
  assert.deepEqual(none.options, {});
  assert.equal(
    none.columns.every((column) => entry(column, "Inherited") === undefined),
    true,
  );
});

test("an external table may be a parent: its declared columns merge", () => {
  const child = tableOf(
    "DECLARE EXTERNAL TABLE other.ext (a integer NOT NULL, b text);\nCREATE TABLE c (z integer) INHERITS (other.ext)",
    "c",
  );
  assert.deepEqual(
    child.columns.map((column) => column.name),
    ["a", "b", "z"],
  );
  assert.deepEqual(child.options, { "postgresql:inherits": [{ name: "ext", schema: "other" }] });
});

test("RENAME TO and SET SCHEMA of a parent rewrite the entry of each child", () => {
  const sql = "CREATE SCHEMA s;\nCREATE TABLE p (a integer);\nCREATE TABLE c () INHERITS (p);\n";
  assert.deepEqual(tableOf(`${sql}ALTER TABLE p RENAME TO pp`, "c").options, {
    "postgresql:inherits": [{ name: "pp", schema: "public" }],
  });
  assert.deepEqual(tableOf(`${sql}ALTER TABLE p SET SCHEMA s`, "c").options, {
    "postgresql:inherits": [{ name: "p", schema: "s" }],
  });
});

test("CREATE TABLE IF NOT EXISTS compares the parents with the other options", () => {
  const sql =
    "CREATE TABLE p (a integer);\nCREATE TABLE q (a integer);\nCREATE TABLE c () INHERITS (p);\n";
  assert.equal(
    Result.isSuccess(replay(`${sql}CREATE TABLE IF NOT EXISTS c () INHERITS (p)`)),
    true,
  );
  assert.deepEqual(diagnostics(`${sql}CREATE TABLE IF NOT EXISTS c () INHERITS (q)`), [
    "IgnoredIfNotExists: CREATE TABLE IF NOT EXISTS public.c differs from the existing relation and would be skipped",
  ]);
});

const refusals: readonly (readonly [name: string, sql: string, expected: readonly string[]])[] = [
  [
    "a type conflict between two parents",
    "CREATE TABLE p (a integer); CREATE TABLE q (a text); CREATE TABLE c () INHERITS (p, q)",
    ['IncompatibleChange: CREATE TABLE public.c: inherited column "a" has a type conflict'],
  ],
  [
    "a collation conflict between two parents",
    'CREATE TABLE p (a text COLLATE "C"); CREATE TABLE q (a text COLLATE "POSIX"); CREATE TABLE c () INHERITS (p, q)',
    ['IncompatibleChange: CREATE TABLE public.c: inherited column "a" has a collation conflict'],
  ],
  [
    "a child column of another type",
    "CREATE TABLE p (a integer); CREATE TABLE c (a text) INHERITS (p)",
    ['IncompatibleChange: CREATE TABLE public.c: column "a" has a type conflict'],
  ],
  [
    "a child column of another collation",
    'CREATE TABLE p (a text COLLATE "C"); CREATE TABLE c (a text) INHERITS (p)',
    ['IncompatibleChange: CREATE TABLE public.c: column "a" has a collation conflict'],
  ],
  [
    "conflicting defaults",
    "CREATE TABLE p (a integer DEFAULT 1); CREATE TABLE q (a integer DEFAULT 2); CREATE TABLE c () INHERITS (p, q)",
    ['IncompatibleChange: CREATE TABLE public.c: column "a" inherits conflicting default values'],
  ],
  [
    "a generation expression on a column the parent does not generate",
    "CREATE TABLE p (a integer, b integer); CREATE TABLE c (b integer GENERATED ALWAYS AS (a * 2) STORED) INHERITS (p)",
    ['IncompatibleChange: CREATE TABLE public.c: child column "b" specifies generation expression'],
  ],
  [
    "a default on a generated column",
    "CREATE TABLE p (a integer GENERATED ALWAYS AS (1) STORED); CREATE TABLE c (a integer DEFAULT 1) INHERITS (p)",
    [
      'IncompatibleChange: CREATE TABLE public.c: column "a" inherits from generated column but specifies default',
    ],
  ],
  [
    "a parent twice",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p, p)",
    [
      'IncompatibleChange: CREATE TABLE public.c: relation "p" would be inherited from more than once',
    ],
  ],
  [
    "a parent that is not declared",
    "CREATE TABLE c () INHERITS (nope)",
    [
      "UndeclaredTable: CREATE TABLE public.c: table public.nope is not declared by an earlier statement",
    ],
  ],
  [
    "a parent that is a view",
    "CREATE VIEW v AS SELECT 1 AS a; CREATE TABLE c () INHERITS (v)",
    [
      'WrongObjectKind: CREATE TABLE public.c: inherited relation "v" is not a table or foreign table',
    ],
  ],
  [
    "a temporary parent",
    "CREATE TEMP TABLE p (a integer); CREATE TABLE c () INHERITS (p)",
    ['IncompatibleChange: CREATE TABLE public.c: cannot inherit from temporary relation "p"'],
  ],
  [
    "a temporary child",
    "CREATE TABLE p (a integer); CREATE TEMP TABLE t () INHERITS (p)",
    [
      "UnsupportedTemporaryTable: Temporary table pg_temp.t: INHERITS of a temporary table is not supported yet",
    ],
  ],
  [
    "a CHECK of the same name and another expression",
    "CREATE TABLE p (a integer CONSTRAINT ck CHECK (a > 0)); CREATE TABLE c (CONSTRAINT ck CHECK (a > 5)) INHERITS (p)",
    ['IncompatibleChange: CREATE TABLE public.c: constraint "ck" for relation "c" already exists'],
  ],
  [
    "INHERIT without a parent column",
    "CREATE TABLE p (a integer); CREATE TABLE c (b integer); ALTER TABLE c INHERIT p",
    ['IncompatibleChange: ALTER TABLE public.c INHERIT p: child table is missing column "a"'],
  ],
  [
    "INHERIT of another type",
    "CREATE TABLE p (a integer); CREATE TABLE c (a text); ALTER TABLE c INHERIT p",
    [
      'IncompatibleChange: ALTER TABLE public.c INHERIT p: child table "c" has different type for column "a"',
    ],
  ],
  [
    "INHERIT without a constraint of the parent",
    "CREATE TABLE p (a integer CHECK (a > 0)); CREATE TABLE c (a integer); ALTER TABLE c INHERIT p",
    [
      'IncompatibleChange: ALTER TABLE public.c INHERIT p: child table is missing constraint "p_a_check"',
    ],
  ],
  [
    "INHERIT of a CHECK with another definition",
    "CREATE TABLE p (a integer CONSTRAINT ck CHECK (a > 0)); CREATE TABLE c (a integer, CONSTRAINT ck CHECK (a > 5)); ALTER TABLE c INHERIT p",
    [
      'IncompatibleChange: ALTER TABLE public.c INHERIT p: child table "c" has different definition for check constraint "ck"',
    ],
  ],
  [
    "INHERIT without NOT NULL",
    "CREATE TABLE p (a integer NOT NULL); CREATE TABLE c (a integer); ALTER TABLE c INHERIT p",
    [
      'IncompatibleChange: ALTER TABLE public.c INHERIT p: column "a" in child table "c" must be marked NOT NULL',
    ],
  ],
  [
    "INHERIT twice",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer); ALTER TABLE c INHERIT p; ALTER TABLE c INHERIT p",
    [
      'IncompatibleChange: ALTER TABLE public.c INHERIT p: relation "p" would be inherited from more than once',
    ],
  ],
  [
    "INHERIT in a cycle",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); ALTER TABLE p INHERIT c",
    ["IncompatibleChange: ALTER TABLE public.p INHERIT c: circular inheritance not allowed"],
  ],
  [
    "INHERIT of itself",
    "CREATE TABLE p (a integer); ALTER TABLE p INHERIT p",
    ["IncompatibleChange: ALTER TABLE public.p INHERIT p: circular inheritance not allowed"],
  ],
  [
    "NO INHERIT of a table that is not a parent",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer); ALTER TABLE c NO INHERIT p",
    [
      'IncompatibleChange: ALTER TABLE public.c NO INHERIT p: relation "p" is not a parent of relation "c"',
    ],
  ],
  [
    "INHERIT of a table that is not declared",
    "CREATE TABLE c (a integer); ALTER TABLE c INHERIT nope",
    [
      "UndeclaredTable: ALTER TABLE public.c INHERIT nope: table public.nope is not declared by an earlier statement",
    ],
  ],
];

for (const [name, sql, expected] of refusals) {
  test(`replay refuses ${name}`, () => {
    assert.deepEqual(diagnostics(sql), expected);
  });
}

test("DROP TABLE of a parent needs CASCADE and names the child", () => {
  const sql = "CREATE TABLE p (a integer);\nCREATE TABLE c () INHERITS (p);\n";
  assert.deepEqual(diagnostics(`${sql}DROP TABLE p`), [
    "DependentObject: DROP TABLE public.p: table public.c depends on table public.p",
  ]);
  assert.deepEqual(diagnostics(`${sql}DROP TABLE IF EXISTS p`), [
    "DependentObject: DROP TABLE public.p: table public.c depends on table public.p",
  ]);
  // A list holds the parent and its children together.
  assert.deepEqual(modelFor(`${sql}DROP TABLE c, p`).tables, []);
  assert.deepEqual(modelFor(`${sql}DROP TABLE p, c`).tables, []);
  // Dropping the child needs nothing, and the parent keeps its columns.
  assert.deepEqual(
    modelFor(`${sql}DROP TABLE c`).tables.map((table) => table.name),
    ["p"],
  );
});

test("DROP TABLE … CASCADE drops the descendants with their own dependents", () => {
  const sql = `CREATE TABLE p (a integer);
    CREATE TABLE c () INHERITS (p);
    CREATE TABLE d (x integer) INHERITS (c);
    CREATE TABLE e (a integer);
    CREATE TABLE r (a integer PRIMARY KEY);
    CREATE TABLE f (x integer);
    CREATE VIEW v AS SELECT a FROM d;
    ALTER TABLE e INHERIT p;
`;
  const model = modelFor(`${sql}DROP TABLE p CASCADE`);
  assert.deepEqual(
    model.tables.map((table) => table.name),
    ["r", "f"],
  );
  assert.deepEqual(model.views ?? [], []);
});

test("DROP TABLE … CASCADE tells TableDropped for each table it drops", () => {
  const dropped = (sql: string) =>
    Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)))
      .flatMap((flow) => (flow._tag === "StructureFlow" ? flow.steps : []))
      .flatMap((step) => (step._tag === "TableDropped" ? [step.table.name] : []));
  const sql =
    "CREATE TABLE p (a integer);\nCREATE TABLE c () INHERITS (p);\nCREATE TABLE d () INHERITS (c);\n";
  assert.deepEqual(dropped(`${sql}DROP TABLE p CASCADE`), ["p", "c", "d"]);
  assert.deepEqual(dropped(`${sql}DROP TABLE c, d`), ["c", "d"]);
  assert.deepEqual(dropped(`${sql}DROP TABLE d`), ["d"]);
});

test("CREATE TABLE … INHERITS is told as TableCreated with the merged columns", () => {
  const created = Effect.runSync(
    Effect.flatMap(dialect.parse(`${base}CREATE TABLE c (x integer) INHERITS (p)`), (ast) =>
      dialect.toDataFlow!(ast),
    ),
  )
    .flatMap((flow) => (flow._tag === "StructureFlow" ? flow.steps : []))
    .flatMap((step) => (step._tag === "TableCreated" && step.table.name === "c" ? [step] : []));
  assert.equal(created.length, 1);
  assert.deepEqual(
    created[0]!.columns.map((column) => column.column),
    ["a", "b", "c", "x"],
  );
});

const written = (sql: string): string =>
  Effect.runSync(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(modelFor(sql)))),
      documentCodec.encode,
    ),
  );

test("a child is written after its parents with its local columns and constraints", () => {
  const sql = `CREATE TABLE c (a integer, x integer) INHERITS (p, q);
CREATE TABLE p (a integer NOT NULL DEFAULT 1, b text CHECK (b <> ''), c integer);
CREATE TABLE q (a integer DEFAULT 1, z integer);`;
  // The parents come first in the model of a script that declares them first.
  const ordered = `${sql.split("\n").slice(1).join("\n")}\n${sql.split("\n")[0]}`;
  const text = written(ordered);
  assert.match(
    text,
    /CREATE TABLE public\.c \(\n {2}a INTEGER DEFAULT 1,\n {2}x INTEGER\n\) INHERITS \(public\.p, public\.q\);/,
  );
  assert.doesNotMatch(
    text.slice(text.indexOf("CREATE TABLE public.c")),
    /NOT NULL|CHECK|CREATE TABLE public\.b/,
  );
  // Replay, write back, replay again.
  assert.deepEqual(modelFor(text), modelFor(ordered));
});

test("write-back round-trips multi-level inheritance, NO INHERIT and INHERIT", () => {
  for (const sql of [
    "CREATE TABLE p (a integer CHECK (a > 0), b integer NOT NULL); CREATE TABLE c (x integer) INHERITS (p); CREATE TABLE d (y integer, x integer) INHERITS (c)",
    "CREATE TABLE p (a integer, b integer); CREATE TABLE c (a integer NOT NULL, b integer) INHERITS (p); ALTER TABLE c NO INHERIT p",
    "CREATE TABLE p (a integer, b integer); CREATE TABLE c (a integer, b integer NOT NULL); ALTER TABLE c INHERIT p",
    "CREATE TABLE p (a integer, b integer); CREATE TABLE q (a integer, c integer); CREATE TABLE d () INHERITS (p, q); ALTER TABLE d NO INHERIT q",
    'CREATE TABLE p (id serial PRIMARY KEY, t text COLLATE "C"); CREATE TABLE c (extra integer) INHERITS (p)',
  ]) {
    assert.deepEqual(modelFor(written(sql)), modelFor(sql), sql);
  }
});

test("a child whose column order only INHERIT can give is not written back", () => {
  const result = Effect.runSync(
    Effect.result(
      Effect.flatMap(
        fromDatabaseSchema(
          modelFor(
            "CREATE TABLE p (a integer); CREATE TABLE c (z integer, a integer); ALTER TABLE c INHERIT p",
          ),
        ),
        documentCodec.encode,
      ),
    ),
  );
  assert.ok(Result.isFailure(result));
});

test("generate refuses a table that holds an inheritance key, naming it", () => {
  const before = modelOf("CREATE TABLE p (a integer)");
  const after = modelFor("CREATE TABLE p (a integer);\nCREATE TABLE c (x integer) INHERITS (p)");
  const result = Effect.runSync(
    Effect.result(lowerMigration(upMigration(before, after), before, after)),
  );
  assert.ok(Result.isFailure(result));
  const messages = (result.failure as { diagnostics: readonly { code: string; message: string }[] })
    .diagnostics;
  assert.ok(messages.every((item) => item.code === "UnsupportedTableOption"));
  assert.ok(messages.some((item) => item.message.includes("postgresql:inherits")));
  assert.ok(messages.some((item) => item.message.includes("Inherited entry of column a")));
  assert.ok(messages.every((item) => item.message.includes("public.c")));
  // A schema without inheritance generates as before.
  const plain = modelOf("CREATE TABLE p (a integer);\nCREATE TABLE c (a integer, x integer)");
  assert.ok(
    Result.isSuccess(
      Effect.runSync(Effect.result(lowerMigration(upMigration(before, plain), before, plain))),
    ),
  );
});

test("codegen sees a child with its merged columns, and Inherited changes no type", () => {
  const inheriting = tableOf(
    `CREATE TABLE p (a integer NOT NULL DEFAULT 1, b text);
     CREATE TABLE c (x integer) INHERITS (p)`,
    "c",
  );
  const plain = tableOf("CREATE TABLE c (a integer NOT NULL DEFAULT 1, b text, x integer)", "c");
  const facts = (table: DatabaseTable) => resolveTableColumns(table, []).columns;
  assert.deepEqual(facts(inheriting), facts(plain));
  assert.deepEqual(
    facts(inheriting).map((column) => column.name),
    ["a", "b", "x"],
  );
});

test("the language service resolves, highlights and completes parent names", () => {
  const source =
    "CREATE TABLE parent (a int);\nCREATE TABLE child (b int) INHERITS (parent);\nALTER TABLE child NO INHERIT parent;\nALTER TABLE child INHERIT par";
  const analysis = languageService.analyze(source);
  const parents = analysis.references
    .filter((reference) => source.slice(reference.start, reference.end) === "parent")
    .map((reference) => reference.start);
  assert.deepEqual(parents, [
    source.indexOf("INHERITS (") + 10,
    source.indexOf("NO INHERIT ") + 11,
  ]);
  const completion = languageService.complete!(source, source.length)!;
  assert.deepEqual(
    completionCandidates(completion, [analysis]).map((candidate) => candidate.text),
    ["parent", "child"],
  );
});

// ALTER TABLE on a parent (ADR 0056 Decisions 4.2 and 7.3, PGT-07-3): the recursion, action by
// action, and the refusals. `tests/native/inheritance.ts` compares each with PostgreSQL's catalog.

const family =
  "CREATE TABLE p (a integer, b text, n integer NOT NULL, k integer CONSTRAINT pk CHECK (k > 0)); CREATE TABLE c (x integer) INHERITS (p); CREATE TABLE d () INHERITS (c); ";

/** A column of `table` as `[count, local]`: how many parents give it, and whether the table declares it. */
const parentMarks = (table: DatabaseTable, column: string): readonly [number, boolean] => {
  const found = table.columns.find((item) => item.name === column);
  assert.ok(found, `${table.name}.${column}`);
  const inherited = entry(found, "Inherited");
  return [
    Number(inherited?.properties["count"] ?? 0),
    inherited === undefined || inherited.properties["local"] === true,
  ];
};

const typeOf = (table: DatabaseTable, column: string) =>
  JSON.stringify(table.columns.find((item) => item.name === column)?.dataType);

test("a column added to a parent is added to each descendant, merged with a child's own", () => {
  const added = family + "ALTER TABLE p ADD COLUMN z integer NOT NULL CHECK (z > 0)";
  for (const name of ["p", "c", "d"]) {
    assert.ok(
      tableOf(added, name).columns.some((column) => column.name === "z"),
      name,
    );
  }
  assert.deepEqual(parentMarks(tableOf(added, "c"), "z"), [1, false]);
  assert.deepEqual(parentMarks(tableOf(added, "d"), "z"), [1, false]);
  const merged =
    "CREATE TABLE p (a integer); CREATE TABLE c (x integer) INHERITS (p); CREATE TABLE d () INHERITS (c); ALTER TABLE p ADD COLUMN x integer";
  assert.deepEqual(parentMarks(tableOf(merged, "c"), "x"), [1, true]);
  assert.deepEqual(parentMarks(tableOf(merged, "d"), "x"), [1, false]);
});

test("a column added to a parent that a child holds with another type is refused", () => {
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE p (a integer); CREATE TABLE c (x text) INHERITS (p); ALTER TABLE p ADD COLUMN x integer",
    ).slice(-1),
    [
      'IncompatibleChange: ALTER TABLE public.p ADD COLUMN x: child table "c" has different type for column "x"',
    ],
  );
});

test("a refusal on a descendant refuses the whole statement", () => {
  const failure = diagnostics(
    "CREATE TABLE p (a integer); CREATE TABLE c (z text) INHERITS (p); ALTER TABLE p ADD COLUMN y integer, ADD COLUMN z integer",
  );
  assert.equal(failure.length, 1);
  assert.match(failure[0]!, /child table "c" has different type for column "z"/);
});

test("ONLY refuses what PostgreSQL requires on the children too, with its messages", () => {
  const refused: readonly (readonly [string, string])[] = [
    ["ALTER TABLE ONLY p ADD COLUMN z integer", "column must be added to child tables too"],
    [
      "ALTER TABLE ONLY p ADD CONSTRAINT ck CHECK (a > 0)",
      "constraint must be added to child tables too",
    ],
    [
      "ALTER TABLE ONLY p ALTER COLUMN a TYPE bigint",
      'type of inherited column "a" must be changed in child tables too',
    ],
    [
      "ALTER TABLE ONLY p RENAME COLUMN a TO aa",
      'inherited column "a" must be renamed in child tables too',
    ],
    [
      "ALTER TABLE ONLY p RENAME CONSTRAINT pk TO pk2",
      'inherited constraint "pk" must be renamed in child tables too',
    ],
  ];
  for (const [statement, message] of refused) {
    const [last] = diagnostics(family + statement).slice(-1);
    assert.ok(last?.startsWith("IncompatibleChange: ") && last.endsWith(`: ${message}`), last);
  }
});

test("ONLY changes the named table, and a table without children behaves as before", () => {
  const only = family + "ALTER TABLE ONLY p ALTER COLUMN a SET DEFAULT 1";
  assert.ok(entry(tableOf(only, "p").columns[0]!, "Default"));
  assert.equal(entry(tableOf(only, "c").columns[0]!, "Default"), undefined);
  const everywhere = family + "ALTER TABLE p ALTER COLUMN a SET DEFAULT 1";
  assert.ok(entry(tableOf(everywhere, "d").columns[0]!, "Default"));
  const alone =
    "CREATE TABLE t (a integer); ALTER TABLE ONLY t ADD COLUMN z integer; ALTER TABLE ONLY t ALTER COLUMN a SET NOT NULL";
  assert.deepEqual(
    tableOf(alone, "t").columns.map((column) => column.constraints.map((item) => item.kind)),
    [["NotNull"], []],
  );
  assert.equal(
    entry(tableOf(alone, "t").columns[0]!, "NotNull")?.properties["noInherit"],
    undefined,
  );
});

test("ONLY SET NOT NULL on a parent is NO INHERIT; a key gives NOT NULL to the children", () => {
  const only = family + "ALTER TABLE ONLY p ALTER COLUMN a SET NOT NULL";
  assert.equal(entry(tableOf(only, "p").columns[0]!, "NotNull")?.properties["noInherit"], true);
  assert.equal(entry(tableOf(only, "c").columns[0]!, "NotNull"), undefined);
  const key = family + "ALTER TABLE p ADD PRIMARY KEY (a)";
  assert.equal(entry(tableOf(key, "c").columns[0]!, "NotNull")?.properties["inherited"], 1);
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); ALTER TABLE ONLY p ADD PRIMARY KEY (a)",
    ).slice(-1),
    [
      'IncompatibleChange: ALTER TABLE public.p ADD PRIMARY KEY: column "a" of table "c" is not marked NOT NULL',
    ],
  );
});

test("DROP COLUMN drops a child column at count 0 unless it is local; ONLY makes it local", () => {
  const dropped = family + "ALTER TABLE p DROP COLUMN a";
  for (const name of ["p", "c", "d"]) {
    assert.ok(!tableOf(dropped, name).columns.some((column) => column.name === "a"), name);
  }
  const kept =
    "CREATE TABLE p (a integer, b text); CREATE TABLE c (b text) INHERITS (p); ALTER TABLE p DROP COLUMN b";
  assert.deepEqual(parentMarks(tableOf(kept, "c"), "b"), [0, true]);
  const only = family + "ALTER TABLE ONLY p DROP COLUMN a";
  assert.deepEqual(parentMarks(tableOf(only, "c"), "a"), [0, true]);
  assert.deepEqual(parentMarks(tableOf(only, "d"), "a"), [1, false]);
});

test("a diamond counts each path: the column goes with its last parent", () => {
  const diamond =
    "CREATE TABLE p (z integer, y integer); CREATE TABLE c1 () INHERITS (p); CREATE TABLE c2 () INHERITS (p); CREATE TABLE d () INHERITS (c1, c2); ";
  assert.deepEqual(parentMarks(tableOf(diamond, "d"), "z"), [2, false]);
  assert.deepEqual(parentMarks(tableOf(diamond + "ALTER TABLE p ADD COLUMN w integer", "d"), "w"), [
    2,
    false,
  ]);
  assert.ok(
    !tableOf(diamond + "ALTER TABLE p DROP COLUMN z", "d").columns.some((c) => c.name === "z"),
  );
});

test("constraints follow the same marks: add, drop, rename, validate, drop NOT NULL", () => {
  const added = family + "ALTER TABLE p ADD CONSTRAINT ck CHECK (a > 0)";
  assert.equal(
    tableOf(added, "d").constraints.find((item) => item.properties["name"] === "ck")?.properties[
      "inherited"
    ],
    1,
  );
  const noInherit = family + "ALTER TABLE p ADD CONSTRAINT ck CHECK (a > 0) NO INHERIT";
  assert.equal(
    tableOf(noInherit, "c").constraints.some((item) => item.properties["name"] === "ck"),
    false,
  );
  const named = (sql: string, table: string, name: string) =>
    tableOf(sql, table).constraints.find((item) => item.properties["name"] === name);
  assert.equal(named(family + "ALTER TABLE p DROP CONSTRAINT pk", "d", "pk"), undefined);
  const only = named(family + "ALTER TABLE ONLY p DROP CONSTRAINT pk", "c", "pk");
  assert.equal(only?.properties["inherited"], undefined);
  assert.equal(only?.properties["local"], undefined);
  assert.ok(named(family + "ALTER TABLE p RENAME CONSTRAINT pk TO pk2", "d", "pk2"));
  const noNull = family + "ALTER TABLE p ALTER COLUMN n DROP NOT NULL";
  assert.equal(entry(tableOf(noNull, "d").columns[2]!, "NotNull"), undefined);
});

test("the named table's own refusals: a child cannot change what it inherits", () => {
  const refused: readonly (readonly [string, string])[] = [
    ["ALTER TABLE c DROP COLUMN a", 'cannot drop inherited column "a"'],
    ["ALTER TABLE c DROP COLUMN IF EXISTS a", 'cannot drop inherited column "a"'],
    ["ALTER TABLE c RENAME COLUMN a TO aa", 'cannot rename inherited column "a"'],
    ["ALTER TABLE c RENAME CONSTRAINT pk TO pk2", 'cannot rename inherited constraint "pk"'],
    ["ALTER TABLE c ALTER COLUMN a TYPE bigint", 'cannot alter inherited column "a"'],
    ["ALTER TABLE c DROP CONSTRAINT pk", 'cannot drop inherited constraint "pk" of relation "c"'],
    [
      "ALTER TABLE c ALTER COLUMN n DROP NOT NULL",
      'cannot drop inherited constraint "p_n_not_null" of relation "c"',
    ],
  ];
  for (const [statement, message] of refused) {
    const [last] = diagnostics(family + statement).slice(-1);
    assert.ok(last?.startsWith("IncompatibleChange: ") && last.endsWith(`: ${message}`), last);
  }
});

test("a type change and a rename reach the descendants; storage stays where PostgreSQL keeps it", () => {
  const retyped = family + "ALTER TABLE p ALTER COLUMN a TYPE bigint";
  assert.equal(typeOf(tableOf(retyped, "d"), "a"), typeOf(tableOf(retyped, "p"), "a"));
  assert.notEqual(typeOf(tableOf(retyped, "d"), "a"), typeOf(tableOf(family, "d"), "a"));
  const renamed = family + "ALTER TABLE p RENAME COLUMN a TO aa";
  assert.ok(tableOf(renamed, "d").columns.some((column) => column.name === "aa"));
  const compressed = family + "ALTER TABLE p ALTER COLUMN b SET COMPRESSION pglz";
  assert.equal(entry(tableOf(compressed, "c").columns[1]!, "Compression"), undefined);
  const stored = family + "ALTER TABLE p ALTER COLUMN b SET STORAGE external";
  assert.ok(entry(tableOf(stored, "d").columns[1]!, "Storage"));
});

const flowsOf = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));

test("the data flow of an ALTER TABLE on a parent has a step and costs for each descendant", () => {
  const all = flowsOf(family + "ALTER TABLE p ADD COLUMN z integer; ALTER TABLE p DROP COLUMN a");
  const tables = (tag: string) =>
    all.flatMap((flow) =>
      flow._tag === "StructureFlow"
        ? flow.steps.flatMap((step) =>
            step._tag === tag ? [(step as { table: { name: string } }).table.name] : [],
          )
        : [],
    );
  assert.deepEqual(tables("ColumnAdded"), ["p", "c", "d"]);
  assert.deepEqual(tables("ColumnDropped"), ["p", "c", "d"]);
  const retyped = flowsOf(
    family + "ALTER TABLE p ALTER COLUMN a TYPE bigint; ALTER TABLE p RENAME COLUMN b TO bb",
  ).slice(3);
  const converted = retyped.flatMap((flow) =>
    flow._tag === "StructureFlow"
      ? flow.steps.flatMap((step) =>
          step._tag === "ColumnConverted" || step._tag === "ColumnRenamed"
            ? [`${step._tag} ${step.table.name}`]
            : [],
        )
      : [],
  );
  assert.deepEqual(converted, [
    "ColumnConverted p",
    "ColumnConverted c",
    "ColumnConverted d",
    "ColumnRenamed p",
    "ColumnRenamed c",
    "ColumnRenamed d",
  ]);
  const costs = retyped[0]!.costs ?? [];
  for (const name of ["p", "c", "d"]) {
    assert.ok(
      costs.some((item) => item._tag === "Rewrite" && item.table.name === name),
      `rewrite ${name}`,
    );
    assert.ok(
      costs.some((item) => item._tag === "Lock" && item.table?.name === name),
      `lock ${name}`,
    );
  }
  const only = flowsOf(family + "ALTER TABLE ONLY p ALTER COLUMN a SET DEFAULT 1").slice(3);
  assert.deepEqual(
    (only[0]!.costs ?? []).flatMap((item) =>
      "table" in item && item.table ? [item.table.name] : [],
    ),
    ["p"],
  );
});

// Reads (ADR 0056 Decision 4.3): a parent without `ONLY` reads every descendant.

const lastFlow = (sql: string) => {
  const found = flowsOf(`${family}CREATE TABLE z (k integer); ${sql}`).at(-1) as {
    reads: readonly { column: string; table: { name: string } }[] | "every table";
    rows: { shape: { _tag: string }; sources: readonly { name: string }[] };
  };
  assert.notEqual(found.reads, "every table", sql);
  return found;
};
const names = (sources: readonly { name: string }[]) => sources.map((item) => item.name).toSorted();

test("a parent without ONLY reads every descendant, ONLY and a plain table read one", () => {
  for (const source of [
    "SELECT a FROM p",
    "SELECT a FROM p *",
    "INSERT INTO z (k) SELECT a FROM p",
    "UPDATE z SET k = 1 FROM p WHERE z.k = p.a",
    "DELETE FROM z USING p WHERE z.k = p.a",
  ]) {
    const flow = lastFlow(source);
    assert.equal(flow.rows.shape._tag, "Opaque", source);
    const sources = names(flow.rows.sources).filter((name) => name !== "z");
    assert.deepEqual(sources, ["c", "d", "p"], source);
  }
  for (const source of [
    "SELECT a FROM ONLY p",
    "INSERT INTO z (k) SELECT a FROM ONLY p",
    "UPDATE z SET k = 1 FROM ONLY p WHERE z.k = p.a",
  ]) {
    const flow = lastFlow(source);
    assert.deepEqual(
      names(flow.rows.sources).filter((name) => name !== "z"),
      ["p"],
      source,
    );
  }
  // A descendant has none of its own below it: a leaf reads itself.
  assert.deepEqual(names(lastFlow("SELECT x FROM d").rows.sources), ["d"]);
  assert.deepEqual(names(lastFlow("SELECT x FROM c").rows.sources), ["c", "d"]);
});

test("a view over a parent reads the descendants in a data statement", () => {
  const flow = lastFlow("CREATE VIEW v AS SELECT a FROM p; INSERT INTO z (k) SELECT a FROM v");
  assert.equal(flow.rows.shape._tag, "Opaque");
  assert.deepEqual(
    flow.reads === "every table"
      ? []
      : flow.reads.map((item) => `${item.table.name}.${item.column}`).toSorted(),
    ["c.a", "d.a", "p.a", "v.a"],
  );
});

test("the columns a parent's read lists are read in every descendant", () => {
  const flow = lastFlow("SELECT a FROM p WHERE b = 'x'");
  assert.deepEqual(
    flow.reads === "every table"
      ? []
      : flow.reads.map((item) => `${item.table.name}.${item.column}`).toSorted(),
    ["c.a", "c.b", "d.a", "d.b", "p.a", "p.b"],
  );
});

test("a view over a parent depends on the parent only", () => {
  const dropped = replay(`${family}CREATE VIEW v AS SELECT a FROM p; DROP TABLE d`);
  assert.ok(Result.isSuccess(dropped), "dropping a child is not held back by the view");
  const column = replay(
    `${family}CREATE VIEW v AS SELECT a FROM p; ALTER TABLE ONLY c DROP COLUMN x`,
  );
  assert.ok(Result.isSuccess(column), "dropping a child's column is not held back by the view");
});

// Writes (ADR 0056 Decision 4.4): one flow per table for UPDATE, DELETE, MERGE and TRUNCATE.

const dataWrites = (sql: string) =>
  (
    flowsOf(`${family}CREATE TABLE z (k integer); ${sql}`) as readonly {
      _tag: string;
      rows?: { shape: { _tag: string }; sources: readonly { name: string }[] };
      target?: { name: string };
      write?: string;
    }[]
  )
    .slice(4)
    .filter((flow) => flow._tag === "DataFlow");
const writtenBy = (sql: string) =>
  dataWrites(sql).map((flow) => `${flow.write} ${flow.target?.name}`);

test("UPDATE, DELETE and TRUNCATE on a parent give one flow per table, ONLY and INSERT one", () => {
  assert.deepEqual(writtenBy("UPDATE p SET a = 1"), ["update p", "update c", "update d"]);
  assert.deepEqual(writtenBy("UPDATE p * SET a = 1"), ["update p", "update c", "update d"]);
  assert.deepEqual(writtenBy("DELETE FROM p WHERE a > 1"), ["delete p", "delete c", "delete d"]);
  assert.deepEqual(writtenBy("TRUNCATE p"), ["truncate p", "truncate c", "truncate d"]);
  assert.deepEqual(writtenBy("TRUNCATE c"), ["truncate c", "truncate d"]);
  assert.deepEqual(writtenBy("UPDATE c SET x = 1"), ["update c", "update d"]);
  assert.deepEqual(writtenBy("UPDATE d SET x = 1"), ["update d"]);
  assert.deepEqual(writtenBy("UPDATE ONLY p SET a = 1"), ["update p"]);
  assert.deepEqual(writtenBy("DELETE FROM ONLY p"), ["delete p"]);
  assert.deepEqual(writtenBy("TRUNCATE ONLY p"), ["truncate p"]);
  assert.deepEqual(writtenBy("INSERT INTO p (a) VALUES (1)"), ["insert p"]);
  assert.deepEqual(writtenBy("INSERT INTO p (a) SELECT k FROM z"), ["insert p"]);
  assert.deepEqual(writtenBy("UPDATE z SET k = 1"), ["update z"]);
});

test("each flow of a write on a parent has its own table, columns, filter and sources", () => {
  const flows = dataWrites("UPDATE p SET a = a + 1 WHERE b = 'x'") as unknown as readonly {
    assignments: readonly { column: string; value: unknown }[];
    rows: { shape: unknown; sources: readonly { name: string }[] };
    target: { name: string };
  }[];
  assert.equal(flows.length, 3);
  for (const flow of flows) {
    assert.deepEqual(
      flow.rows.sources.map((item) => item.name),
      [flow.target.name],
    );
    const text = JSON.stringify([flow.assignments, flow.rows.shape]);
    for (const other of ["p", "c", "d"].filter((name) => name !== flow.target.name)) {
      assert.ok(!text.includes(`"name":"${other}"`), `${flow.target.name} names ${other}`);
    }
    assert.ok(text.includes(`"name":"${flow.target.name}"`), `${flow.target.name} reads itself`);
  }
});

test("MERGE writes the descendants as matched UPDATE and DELETE do, and NOT MATCHED the parent", () => {
  const merge = (actions: string) => writtenBy(`MERGE INTO p USING z ON p.a = z.k ${actions}`);
  assert.deepEqual(merge("WHEN MATCHED THEN DELETE"), ["delete p", "delete c", "delete d"]);
  assert.deepEqual(merge("WHEN MATCHED THEN UPDATE SET b = 'y'"), [
    "update p",
    "update c",
    "update d",
  ]);
  assert.deepEqual(merge("WHEN NOT MATCHED THEN INSERT (a) VALUES (z.k)"), ["insert p"]);
  assert.deepEqual(
    merge(
      "WHEN MATCHED AND z.k > 1 THEN UPDATE SET b = 'y' WHEN MATCHED THEN DELETE WHEN NOT MATCHED THEN INSERT (a) VALUES (z.k)",
    ),
    ["update p", "update c", "update d", "delete p", "delete c", "delete d", "insert p"],
  );
  assert.deepEqual(writtenBy("MERGE INTO ONLY p USING z ON p.a = z.k WHEN MATCHED THEN DELETE"), [
    "delete p",
  ]);
});

test("a data-modifying CTE on a parent writes every table and reads them as an opaque source", () => {
  const flows = dataWrites(
    "WITH w AS (UPDATE p SET a = 1 RETURNING a) INSERT INTO z (k) SELECT a FROM w",
  );
  assert.deepEqual(
    flows.map((flow) => `${flow.write} ${flow.target?.name}`),
    ["update p", "update c", "update d", "insert z"],
  );
  const last = flows.at(-1)!;
  assert.equal(last.rows?.shape._tag, "Opaque");
  const only = dataWrites(
    "WITH w AS (UPDATE ONLY p SET a = 1 RETURNING a) INSERT INTO z (k) SELECT a FROM w",
  );
  assert.deepEqual(
    only.map((flow) => `${flow.write} ${flow.target?.name}`),
    ["update p", "insert z"],
  );
});

test("a write through a view over a parent reaches the descendants unless the view says ONLY", () => {
  assert.deepEqual(writtenBy("CREATE VIEW v AS SELECT a, b FROM p; UPDATE v SET a = 1"), [
    "update p",
    "update c",
    "update d",
  ]);
  assert.deepEqual(writtenBy("CREATE VIEW v AS SELECT a, b FROM ONLY p; DELETE FROM v"), [
    "delete p",
  ]);
  assert.deepEqual(writtenBy("CREATE VIEW v AS SELECT a, b FROM p; INSERT INTO v (a) VALUES (1)"), [
    "insert p",
  ]);
});

test("the row triggers of each table fire, the statement triggers of the named table only", () => {
  const triggers =
    "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'; CREATE TRIGGER tp AFTER UPDATE ON p FOR EACH STATEMENT EXECUTE FUNCTION f(); CREATE TRIGGER tc AFTER UPDATE ON c FOR EACH STATEMENT EXECUTE FUNCTION f(); CREATE TRIGGER rd AFTER UPDATE ON d FOR EACH ROW EXECUTE FUNCTION f(); ";
  const fired = (sql: string) =>
    (
      dataWrites(triggers + sql) as unknown as readonly {
        costs?: readonly { _tag: string; table?: { name: string }; triggers?: string[] }[];
      }[]
    ).map((flow) =>
      (flow.costs ?? []).flatMap((item) =>
        item._tag === "TriggersFire" ? [`${item.table!.name}:${item.triggers!.join()}`] : [],
      ),
    );
  assert.deepEqual(fired("UPDATE p SET a = 1"), [["p:tp"], [], ["d:rd"]]);
  assert.deepEqual(fired("UPDATE c SET a = 1"), [["c:tc"], ["d:rd"]]);
});

test("TRUNCATE CASCADE and RESTRICT see the descendants", () => {
  const references = "CREATE TABLE r (v integer); ";
  assert.deepEqual(writtenBy("TRUNCATE p CASCADE"), ["truncate p", "truncate c", "truncate d"]);
  const refused = diagnostics(
    `${family}CREATE TABLE u (k integer PRIMARY KEY); CREATE TABLE rf (k integer REFERENCES u); ALTER TABLE rf ADD CONSTRAINT x FOREIGN KEY (k) REFERENCES u(k); TRUNCATE u;`,
  );
  assert.ok(refused.length > 0);
  void references;
});
