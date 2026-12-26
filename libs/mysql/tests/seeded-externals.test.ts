// MYF-03 S4: the per-call `externals` seed of `toDatabaseSchema` (ADR 0036 amendment A2, ADR 0038
// Decision 1). Seeded external tables count as declared before the first statement; a qualified
// one is visible while its database is unmanaged, hidden while the document manages that
// database and visible again once it is dropped; an unqualified one is never visible, without a
// diagnostic; an authored declaration replaces the seed of its key from its statement; and the
// result's `externals.tables` hold the visible seeds first, in seed order, then the authored
// declarations in document order. A profile without external tables ignores the option.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseExternals, DatabaseSchema, ExternalUse } from "@uncutsql/core";

import { schema, toDatabaseSchema, trivia } from "../src/index.ts";
import type { ReplayOptions } from "../src/index.ts";

const schemaDocument = document(schema, trivia);
const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const modelOf = (text: string): DatabaseSchema =>
  run(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast)));

const read = (sql: string, options: ReplayOptions = {}) =>
  run(
    Effect.result(
      Effect.flatMap(schemaDocument.decode(sql), (ast) => toDatabaseSchema(ast, "after", options)),
    ),
  );

const replay = (sql: string, options: ReplayOptions = {}): DatabaseSchema => {
  const result = read(sql, options);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : sql);
  return result.success;
};

const failuresOf = (sql: string, options: ReplayOptions = {}) => {
  const result = read(sql, options);
  assert.ok(Result.isFailure(result) && result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics.map((item) => [item.code, item.statement]);
};

const declarations = `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY, email VARCHAR(10), UNIQUE (email));
DECLARE EXTERNAL TABLE auth.roles (id INT PRIMARY KEY);`;

const seed: DatabaseExternals = modelOf(declarations).externals!;

const names = (model: DatabaseSchema): readonly string[] =>
  (model.externals?.tables ?? []).map((table) => `${table.identity.schema}.${table.name}`);

test("seeds are visible before the first statement", () => {
  const fk = `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`;
  // The reference at statement 0 resolves against the seed, and the result is the model of the
  // declarations followed by the document.
  assert.deepEqual(replay(fk, { externals: seed }), modelOf(`${declarations}\n${fk}`));
  // Without the seed the same document fails at its statement.
  assert.deepEqual(failuresOf(fk), [["UndeclaredNamespace", 0]]);
});

test("a seed alone causes no diagnostic, and a document declaring it again replaces it", () => {
  assert.deepEqual(replay("", { externals: seed }).externals, seed);
  assert.deepEqual(replay("", { externals: seed }).tables, []);
  // The document's own declarations of the same keys give the same model, with or without the
  // seed: the authored declaration replaces the seed of its key.
  assert.deepEqual(replay(declarations, { externals: seed }), replay(declarations));
  assert.deepEqual(
    replay(`${declarations}\nCREATE TABLE c (x INT);`, { externals: seed }),
    modelOf(`${declarations}\nCREATE TABLE c (x INT);`),
  );
});

test("qualified unmanaged seeds are included; unqualified seeds are always hidden, without a diagnostic", () => {
  const unqualified: DatabaseExternals = {
    tables: [
      { columns: [], constraints: [], identity: { name: "loose" }, name: "loose", options: {} },
    ],
  };
  const both: DatabaseExternals = { tables: [...seed.tables!, ...unqualified.tables!] };
  // The qualified seed is included, the unqualified one never is, and neither diagnoses.
  assert.deepEqual(names(replay("", { externals: both })), ["auth.users", "auth.roles"]);
  // An unqualified reference never reads an unqualified seed: the replay is exactly the replay
  // without the option.
  const sql = `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES loose (id));`;
  assert.deepEqual(read(sql, { externals: unqualified }), read(sql));
  assert.deepEqual(replay(sql, { externals: unqualified }).externals, undefined);
});

test("seeds are hidden while their namespace is managed and reappear after drop", () => {
  // While the document manages auth, both seeds are hidden and absent from the result.
  assert.deepEqual(replay("CREATE DATABASE auth;", { externals: seed }).externals, undefined);
  // A reference while managed behaves exactly as the replay without the seed.
  const managed = `CREATE DATABASE auth;\nCREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`;
  assert.deepEqual(read(managed, { externals: seed }), read(managed));
  // Once the database is dropped the seeds reappear, in seed order, and references resolve.
  const dropped = `CREATE DATABASE auth;\nDROP DATABASE auth;`;
  assert.deepEqual(names(replay(dropped, { externals: seed })), ["auth.users", "auth.roles"]);
  const afterDrop = `${dropped}\nCREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`;
  assert.deepEqual(names(replay(afterDrop, { externals: seed })), ["auth.users", "auth.roles"]);
  assert.deepEqual(failuresOf(afterDrop), [["UndeclaredNamespace", 2]]);
  // Hiding is per database: a seed in another, unmanaged database stays visible.
  const other: DatabaseExternals = modelOf(
    `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);\nDECLARE EXTERNAL TABLE other.roles (id INT PRIMARY KEY);`,
  ).externals!;
  assert.deepEqual(names(replay("CREATE DATABASE auth;", { externals: other })), ["other.roles"]);
});

test("an authored declaration replaces the same-key seed from its statement", () => {
  // Before the declaration the seed answers: the reference to the seed-only column resolves.
  const before = `CREATE TABLE a (x VARCHAR(10), FOREIGN KEY (x) REFERENCES auth.users (email));\nDECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);`;
  const beforeModel = replay(before, { externals: seed });
  // The replaced seed is gone from the result; the other seed keeps its place before the
  // authored table (visible-seed then authored order).
  assert.deepEqual(names(beforeModel), ["auth.roles", "auth.users"]);
  const tables = beforeModel.externals?.tables;
  assert.ok(tables !== undefined);
  const authored = tables.find((table) => table.name === "users");
  assert.ok(authored !== undefined);
  assert.deepEqual(
    authored.columns.map((column) => column.name),
    ["id"],
  );
  // From the declaration statement the authored table answers: the seed-only column is gone.
  const after = `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);\nCREATE TABLE a (x VARCHAR(10), FOREIGN KEY (x) REFERENCES auth.users (email));`;
  assert.deepEqual(failuresOf(after, { externals: seed }), [["UndeclaredColumn", 1]]);
  // The result holds the visible seeds first, in seed order, then the authored declarations.
  const ordered = replay(`DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);`, {
    externals: seed,
  });
  assert.deepEqual(names(ordered), ["auth.roles", "auth.users"]);
});

test("a reference the seed does not declare fails as without the seed", () => {
  const sql = `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.missing (id));`;
  assert.deepEqual(read(sql, { externals: seed }), read(sql));
  assert.deepEqual(failuresOf(sql, { externals: seed }), failuresOf(sql));
});

test("replays are independent per call", () => {
  const sql = `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`;
  const other: DatabaseExternals = modelOf(
    `DECLARE EXTERNAL TABLE other.things (id INT PRIMARY KEY);`,
  ).externals!;
  const first = replay(sql, { externals: seed });
  assert.deepEqual(names(first), ["auth.users", "auth.roles"]);
  // A seed that does not declare the reference changes nothing: the same failure as without it.
  assert.deepEqual(read(sql, { externals: other }), read(sql));
  assert.deepEqual(failuresOf(sql, { externals: other }), [["UndeclaredNamespace", 0]]);
  // Repeating the first call gives the first result: no state leaks between calls.
  assert.deepEqual(replay(sql, { externals: seed }), first);
});

test("managed-namespace hiding folds case, both spelling directions (S4 review)", () => {
  const lower = modelOf(`DECLARE EXTERNAL TABLE app.users (id INT PRIMARY KEY);`).externals!;
  const upper = modelOf(`DECLARE EXTERNAL TABLE App.users (id INT PRIMARY KEY);`).externals!;
  for (const { managed, option, reference } of [
    { managed: "App", option: lower, reference: "app.users" },
    { managed: "app", option: upper, reference: "App.users" },
  ]) {
    const sql = `CREATE DATABASE ${managed};\nCREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${reference} (id));`;
    // The reference behaves exactly as without the seed: the no-seed CaseMismatch is preserved,
    // where the exact-spelling hiding once let the seed resolve it silently.
    assert.deepEqual(failuresOf(sql), [["CaseMismatch", 1]]);
    assert.deepEqual(read(sql, { externals: option }), read(sql));
    assert.deepEqual(failuresOf(sql, { externals: option }), [["CaseMismatch", 1]]);
    // The hidden seed is omitted from the final result...
    assert.equal(replay(`CREATE DATABASE ${managed};`, { externals: option }).externals, undefined);
    // ...and reappears once the database is dropped, resolving references again.
    const dropped = `CREATE DATABASE ${managed};\nDROP DATABASE ${managed};`;
    assert.deepEqual(names(replay(dropped, { externals: option })), [reference]);
    const afterDrop = `${dropped}\nCREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${reference} (id));`;
    assert.deepEqual(names(replay(afterDrop, { externals: option })), [reference]);
    assert.deepEqual(failuresOf(afterDrop), [["UndeclaredNamespace", 2]]);
  }
});

test("seed ingestion is total: malformed containers are no seed and never throw (S4 review)", () => {
  const fk = `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.users (id));`;
  for (const externals of [null, 5, [], {}, { tables: {} }, { tables: null }, { tables: "x" }]) {
    const option = externals as unknown as DatabaseExternals;
    assert.doesNotThrow(() => read(fk, { externals: option }));
    assert.deepEqual(read(fk, { externals: option }), read(fk));
    assert.equal(replay("", { externals: option }).externals, undefined);
  }
});

test("an invalid seed entry is skipped atomically: identity, columns, constraints (S4 review)", () => {
  const valid = modelOf(`DECLARE EXTERNAL TABLE app.users (id INT PRIMARY KEY);`).externals!
    .tables![0]!;
  const view = `CREATE VIEW v AS SELECT id FROM app.users;`;
  const cases: readonly unknown[] = [
    // An extra identity key.
    { tables: [{ ...valid, identity: { future: 1, name: "users", schema: "app" } }] },
    // Bad columns: not an array, and a column whose key is not its folded name.
    { tables: [{ ...valid, columns: "nope" }] },
    {
      tables: [
        {
          ...valid,
          columns: [{ constraints: [], dataType: { name: "int" }, key: "ID", name: "id" }],
        },
      ],
    },
    // Bad constraints: not an array.
    { tables: [{ ...valid, constraints: {} }] },
  ];
  for (const externals of cases) {
    const option = externals as DatabaseExternals;
    const uses: ExternalUse[] = [];
    // A view reference behaves as without the seed and tells no use...
    assert.deepEqual(
      read(view, { externals: option, onExternalUse: (use) => uses.push(use) }),
      read(view),
    );
    assert.deepEqual(uses, []);
    // ...and the invalid entry never reaches the result, partially or whole.
    assert.equal(replay("", { externals: option }).externals, undefined);
  }
});

test("unknown columns and named or extra-props keys are skipped atomically (S4 review)", () => {
  const valid = modelOf(`DECLARE EXTERNAL TABLE app.users (id INT PRIMARY KEY);`).externals!
    .tables![0]!;
  const fk = `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.users (id));`;
  const cases: readonly unknown[] = [
    // A key naming an undeclared column.
    {
      tables: [
        { ...valid, constraints: [{ kind: "PrimaryKey", properties: { columns: ["nope"] } }] },
      ],
    },
    // A named key.
    {
      tables: [
        {
          ...valid,
          constraints: [{ kind: "PrimaryKey", name: "pk", properties: { columns: ["id"] } }],
        },
      ],
    },
    // A key with extra properties.
    {
      tables: [
        {
          ...valid,
          constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"], name: "pk" } }],
        },
      ],
    },
  ];
  for (const externals of cases) {
    const option = externals as DatabaseExternals;
    const uses: ExternalUse[] = [];
    // A foreign key reference behaves as without the seed and tells no use...
    assert.deepEqual(
      read(fk, { externals: option, onExternalUse: (use) => uses.push(use) }),
      read(fk),
    );
    assert.deepEqual(uses, []);
    // ...and no malformed shape reaches the result.
    assert.equal(replay("", { externals: option }).externals, undefined);
  }
});

test("a malformed first duplicate never wins deduplication (S4 review)", () => {
  const valid = modelOf(`DECLARE EXTERNAL TABLE app.users (id INT PRIMARY KEY);`).externals!
    .tables![0]!;
  const malformed = { ...valid, identity: { future: 1, name: "users", schema: "app" } };
  for (const tables of [
    [malformed, valid],
    [valid, malformed],
  ]) {
    const model = replay("", { externals: { tables } as unknown as DatabaseExternals });
    assert.deepEqual(names(model), ["app.users"]);
    const entries = model.externals?.tables;
    assert.ok(entries !== undefined && entries.length === 1);
    assert.deepEqual(
      entries[0]!.columns.map((column) => column.name),
      ["id"],
    );
    assert.deepEqual(entries[0]!.identity, { name: "users", schema: "app" });
  }
});

/** The valid `app.t (id INT PRIMARY KEY)` seed the read-back proof regressions build on. */
const proofDefaults = {
  columns: [{ constraints: [], dataType: { name: "int" }, key: "id", name: "id" }],
  constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
  identity: { name: "t", schema: "app" },
  name: "t",
  options: {},
};

const proofTable = (over: Record<string, unknown> = {}) => ({ ...proofDefaults, ...over });

const proofColumn = (dataType: Record<string, unknown>, name = "id") => ({
  constraints: [],
  dataType,
  key: name,
  name,
});

test("seed ingestion runs the complete S3 read-back proof: datatype bounds and identifier rules (S4 review)", () => {
  const fk = `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.t (id));`;
  const cases: readonly (readonly [string, Record<string, unknown>])[] = [
    [
      "VARCHAR length 65536 with UNIQUE",
      proofTable({
        columns: [proofColumn({ length: 65536, name: "varchar" })],
        constraints: [{ kind: "Unique", properties: { columns: ["id"] } }],
      }),
    ],
    [
      "DECIMAL precision 0 scale 0",
      proofTable({ columns: [proofColumn({ name: "decimal", precision: 0, scale: 0 })] }),
    ],
    ["TIMESTAMP fsp 7", proofTable({ columns: [proofColumn({ fsp: 7, name: "timestamp" })] })],
    ["an empty table name", proofTable({ identity: { name: "", schema: "app" }, name: "" })],
    ["an empty schema", proofTable({ identity: { name: "t", schema: "" } })],
    [
      "an empty column name",
      proofTable({
        columns: [{ constraints: [], dataType: { name: "int" }, key: "", name: "" }],
        constraints: [{ kind: "PrimaryKey", properties: { columns: [""] } }],
      }),
    ],
    [
      "an empty column key",
      proofTable({
        columns: [{ constraints: [], dataType: { name: "int" }, key: "", name: "v" }],
        constraints: [],
      }),
    ],
    [
      "a NUL in the table name",
      proofTable({ identity: { name: "a\u0000b", schema: "app" }, name: "a\u0000b" }),
    ],
  ];
  for (const [label, entry] of cases) {
    const externals = { tables: [entry] } as unknown as DatabaseExternals;
    const uses: ExternalUse[] = [];
    const tell = (use: ExternalUse): void => {
      uses.push(use);
    };
    // Skipped atomically as no seed: the empty replay succeeds, diagnosing nothing and carrying
    // nothing into the result...
    const empty = read("", { externals, onExternalUse: tell });
    assert.ok(Result.isSuccess(empty), label);
    assert.equal(empty.success.externals, undefined, label);
    // ...a reference behaves exactly as without the seed, and no use is told.
    assert.deepEqual(read(fk, { externals, onExternalUse: tell }), read(fk), label);
    assert.deepEqual(uses, [], label);
  }
});

test("a seed that reads back as itself is accepted: bound and canonical controls (S4 review)", () => {
  const fk = `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.t (id));`;
  const controls: readonly Record<string, unknown>[] = [
    proofTable({
      columns: [
        { constraints: [], dataType: { name: "int" }, key: "id", name: "id" },
        proofColumn({ length: 65535, name: "varchar" }, "v"),
      ],
    }),
    proofTable({
      columns: [
        { constraints: [], dataType: { name: "int" }, key: "id", name: "id" },
        proofColumn({ name: "decimal", precision: 10, scale: 2 }, "v"),
      ],
    }),
    proofTable({
      columns: [
        { constraints: [], dataType: { name: "int" }, key: "id", name: "id" },
        proofColumn({ fsp: 6, name: "timestamp" }, "v"),
      ],
    }),
    proofTable({
      columns: [
        { constraints: [], dataType: { name: "int" }, key: "id", name: "id" },
        proofColumn({ fsp: 0, name: "timestamp" }, "v"),
      ],
    }),
    proofTable({
      columns: [
        { constraints: [], dataType: { name: "int" }, key: "id", name: "id" },
        proofColumn(
          {
            charset: "utf8mb4",
            collation: "utf8mb4_general_ci",
            length: 10,
            name: "varchar",
          },
          "v",
        ),
      ],
    }),
  ];
  for (const entry of controls) {
    const externals = { tables: [entry] } as unknown as DatabaseExternals;
    const uses: ExternalUse[] = [];
    // Visible before statement 0 and in the result, resolving the reference and telling one use.
    assert.deepEqual(names(replay("", { externals })), ["app.t"]);
    const model = replay(fk, { externals, onExternalUse: (use) => uses.push(use) });
    assert.deepEqual(names(model), ["app.t"]);
    assert.equal(uses.length, 1);
    assert.deepEqual(uses[0]!.externals.tables![0]!.identity, { name: "t", schema: "app" });
    assert.deepEqual(
      uses[0]!.externals.tables![0]!.columns.map((column) => column.name),
      ["id"],
    );
  }
  // A modelOf-produced declaration seed still proves, as every existing test relies on.
  assert.deepEqual(names(replay("", { externals: seed })), ["auth.users", "auth.roles"]);
});

test("a seed the proof refuses never wins first-key-wins (S4 review)", () => {
  const valid = modelOf(`DECLARE EXTERNAL TABLE app.t (id INT PRIMARY KEY);`).externals!
    .tables![0]!;
  // The same key, shape-valid but refused by the read-back proof: VARCHAR length 65536.
  const refused = proofTable({ columns: [proofColumn({ length: 65536, name: "varchar" })] });
  for (const tables of [
    [refused, valid],
    [valid, refused],
  ]) {
    const model = replay("", { externals: { tables } as unknown as DatabaseExternals });
    assert.deepEqual(names(model), ["app.t"]);
    const entries = model.externals?.tables;
    assert.ok(entries !== undefined && entries.length === 1);
    // The valid table wins verbatim, in either order.
    assert.deepEqual(entries[0], valid);
  }
});

// MYF-03 fail-closed non-ASCII (decision 2026-12-25 item 11): the seed replay keys use the
// fail-closed part relation — exact non-ASCII spellings resolve and attribute to their exact
// declaration; unproven non-ASCII aliases are refused with the dedicated UnprovenCaseAlias
// diagnostic instead of an ordinary absence.

test("non-ASCII seeds resolve by exact spelling and refuse unproven aliases", () => {
  const OS_CAPS = "ΟΣ";
  const osRegular = "οσ";
  const I_DOT = "İ";
  // An exact non-ASCII reference resolves against the seed and attributes the use to the exact
  // stored spelling.
  const greekSeed: DatabaseExternals = modelOf(
    `DECLARE EXTERNAL TABLE ext.${osRegular} (id INT PRIMARY KEY);`,
  ).externals!;
  const uses: ExternalUse[] = [];
  const exact = replay(
    `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${osRegular} (id));`,
    {
      externals: greekSeed,
      onExternalUse: (use) => uses.push(use),
    },
  );
  assert.deepEqual(names(exact), [`ext.${osRegular}`]);
  assert.deepEqual(
    uses.map((use) => use.externals.tables?.[0]?.identity),
    [{ name: osRegular, schema: "ext" }],
  );
  // The native-evidence alias (declared ΟΣ, referenced οσ) is refused with the dedicated code.
  const capsSeed: DatabaseExternals = modelOf(
    `DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);`,
  ).externals!;
  assert.deepEqual(
    failuresOf(`CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${osRegular} (id));`, {
      externals: capsSeed,
    }),
    [["UnprovenCaseAlias", 0]],
  );
  // The reverse direction (declared İ, ASCII reference i) is refused too.
  const dotSeed: DatabaseExternals = modelOf(
    `DECLARE EXTERNAL TABLE ext.${I_DOT} (id INT PRIMARY KEY);`,
  ).externals!;
  assert.deepEqual(
    failuresOf(`CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.i (id));`, {
      externals: dotSeed,
    }),
    [["UnprovenCaseAlias", 0]],
  );
  // ASCII seeds keep their proven behavior: an exact reference resolves, a case variant is a
  // CaseMismatch, never the dedicated code.
  assert.deepEqual(
    failuresOf(`CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.USERS (id));`, {
      externals: seed,
    }),
    [["CaseMismatch", 0]],
  );
});

// Review turn 20, blocker 1: seed hiding reads the same fail-closed name relation as the
// declaration and reference paths. A managed database hides a seed only on an exact or proven
// ASCII case-variant spelling, in either direction; a non-ASCII pair no Unicode fold can compare
// does NOT hide the seed — hiding it would silently suppress the references that the dedicated
// alias diagnostic must refuse. An exact reference to a visible seed whose database may alias a
// live managed namespace is ambiguous and refused before attribution or use recording (review
// turn 21 blocker 2); the ambiguity clears when the namespace is dropped. Unproven alias
// spellings are refused, never resolved through an invented mapping.

test("a non-ASCII seed schema is not hidden by a managed database it may alias, and an exact match against it is refused as ambiguous (review turn 21, blocker 2)", () => {
  const UMLAUT_CAPS = "Ä";
  const umlaut = "ä";
  for (const [seedSchema, managedDb] of [
    [`${umlaut}pp`, `${UMLAUT_CAPS}pp`],
    [`${UMLAUT_CAPS}pp`, `${umlaut}pp`],
  ] as const) {
    const seedSchemaExternals: DatabaseExternals = modelOf(
      `DECLARE EXTERNAL TABLE ${seedSchema}.t (id INT PRIMARY KEY);`,
    ).externals!;
    const aliasSchema = seedSchema === `${umlaut}pp` ? `${UMLAUT_CAPS}pp` : `${umlaut}pp`;
    // The seed is NOT hidden by the may-alias managed database — but an otherwise exact reference
    // to it is AMBIGUOUS (it may name the managed database's object) and is refused with the
    // dedicated diagnostic before any validation attribution or use recording, in the CREATE
    // foreign-key path.
    assert.deepEqual(
      failuresOf(
        `CREATE DATABASE ${managedDb}; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${seedSchema}.t (id));`,
        { externals: seedSchemaExternals },
      ),
      [["UnprovenCaseAlias", 1]],
      `${seedSchema} vs ${managedDb}, exact reference`,
    );
    // The same ambiguity refusal in the view FROM path and the ALTER ADD FOREIGN KEY path.
    assert.deepEqual(
      failuresOf(`CREATE DATABASE ${managedDb}; CREATE VIEW v AS SELECT id FROM ${seedSchema}.t;`, {
        externals: seedSchemaExternals,
      }),
      [["UnprovenCaseAlias", 1]],
      `${seedSchema} vs ${managedDb}, view`,
    );
    assert.deepEqual(
      failuresOf(
        `CREATE DATABASE ${managedDb}; CREATE TABLE c (x INT); ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ${seedSchema}.t (id);`,
        { externals: seedSchemaExternals },
      ),
      [["UnprovenCaseAlias", 2]],
      `${seedSchema} vs ${managedDb}, ALTER`,
    );
    // The may-alias spelling is refused too — neither hidden nor resolved through an unproven
    // alias — with and without the managed database.
    assert.deepEqual(
      failuresOf(
        `CREATE DATABASE ${managedDb}; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${aliasSchema}.t (id));`,
        { externals: seedSchemaExternals },
      ),
      [["UnprovenCaseAlias", 1]],
      `${seedSchema} vs ${managedDb}, alias ${aliasSchema}`,
    );
    assert.deepEqual(
      failuresOf(`CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${aliasSchema}.t (id));`, {
        externals: seedSchemaExternals,
      }),
      [["UnprovenCaseAlias", 0]],
    );
    // Without any managed database there is no ambiguity: the exact seed spelling resolves.
    const free = read(`CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${seedSchema}.t (id));`, {
      externals: seedSchemaExternals,
    });
    assert.ok(
      Result.isSuccess(free),
      `${seedSchema} free: ${Result.isFailure(free) ? free.failure.message : ""}`,
    );
    // The ambiguity clears when the managed namespace is dropped: the exact reference resolves
    // and the seed reappears in the result.
    const dropped = read(
      `CREATE DATABASE ${managedDb}; DROP DATABASE ${managedDb}; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${seedSchema}.t (id));`,
      { externals: seedSchemaExternals },
    );
    assert.ok(
      Result.isSuccess(dropped),
      `${seedSchema} vs ${managedDb} dropped: ${Result.isFailure(dropped) ? dropped.failure.message : ""}`,
    );
    assert.deepEqual(
      dropped.success.externals?.tables?.map((table) => table.identity),
      [{ name: "t", schema: seedSchema }],
    );
  }
});

test("seed hiding and drop reappearance keep their proven ASCII behavior (review turn 20, blocker 1)", () => {
  const appSeed: DatabaseExternals = modelOf(
    "DECLARE EXTERNAL TABLE app.t (id INT PRIMARY KEY);",
  ).externals!;
  // A proven ASCII case-variant managed database hides the seed in either direction, and the
  // reference keeps the managed path's CaseMismatch.
  for (const managedDb of ["App", "APP"]) {
    assert.deepEqual(
      failuresOf(
        `CREATE DATABASE ${managedDb}; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.t (id));`,
        {
          externals: appSeed,
        },
      ),
      [["CaseMismatch", 1]],
      managedDb,
    );
  }
  // An exact managed database hides the seed too: the reference stays on the managed path, where
  // an exactly declared database makes it a deferred managed reference — accepted, with the seed
  // hidden from the result, as before the fail-closed relation existed.
  const exactManaged = read(
    "CREATE DATABASE app; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.t (id));",
    { externals: appSeed },
  );
  assert.ok(
    Result.isSuccess(exactManaged),
    Result.isFailure(exactManaged) ? exactManaged.failure.message : "",
  );
  assert.deepEqual(exactManaged.success.externals, undefined);
  // Once the managed database is dropped the seed is visible again and the exact reference
  // resolves, as before the fail-closed relation existed.
  const reappeared = read(
    "CREATE DATABASE App; DROP DATABASE App; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.t (id));",
    { externals: appSeed },
  );
  assert.ok(
    Result.isSuccess(reappeared),
    Result.isFailure(reappeared) ? reappeared.failure.message : "",
  );
  assert.deepEqual(
    reappeared.success.externals?.tables?.map((table) => table.identity),
    [{ name: "t", schema: "app" }],
  );
});

test("an ambiguous exact seed match records no use, and the use appears once the namespace is dropped (review turn 21, blocker 2)", () => {
  const UMLAUT_CAPS = "Ä";
  const umlaut = "ä";
  const seedExternals: DatabaseExternals = modelOf(
    `DECLARE EXTERNAL TABLE ${umlaut}pp.t (id INT PRIMARY KEY);`,
  ).externals!;
  // The exact reference to the visible seed is ambiguous while the may-alias managed database
  // exists: refused before any validation attribution or use recording — the callback is never
  // told, because a failing replay never reports.
  const uses: ExternalUse[] = [];
  const ambiguous = read(
    `CREATE DATABASE ${UMLAUT_CAPS}pp; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${umlaut}pp.t (id));`,
    { externals: seedExternals, onExternalUse: (use) => uses.push(use) },
  );
  assert.ok(Result.isFailure(ambiguous), "the ambiguous reference replayed");
  assert.deepEqual(uses, []);
  // Control: once the namespace is dropped the ambiguity clears, the exact reference resolves
  // and exactly one use is recorded at the reference statement.
  const usesAfter: ExternalUse[] = [];
  const cleared = read(
    `CREATE DATABASE ${UMLAUT_CAPS}pp; DROP DATABASE ${UMLAUT_CAPS}pp; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${umlaut}pp.t (id));`,
    { externals: seedExternals, onExternalUse: (use) => usesAfter.push(use) },
  );
  assert.ok(Result.isSuccess(cleared), Result.isFailure(cleared) ? cleared.failure.message : "");
  assert.equal(usesAfter.length, 1);
  assert.equal(usesAfter[0]!.statement, 2);
});
