// The shared external-validation gateway (MYF-03 S3, review turns 8-10): every reviewer
// reproduction as a regression. Repeated folded columns within one key; unknown own keys at the
// container, table, identity, column and constraint levels; malformed shapes that once defected
// core traversals (and threw synchronously at canonical call time); unsupported or unprovable
// externals that canonical once dropped silently; case-variant managed namespaces that canonical
// once omitted (turn 9, canonical-only since turn 10); and malformed managed namespaces that
// once defected collectors (turn 10). Every case runs through fromDatabaseSchema and
// canonicalDatabaseSchema, over JSON-restored models, and must fail in the error channel — never
// a defect, never a silent drop. Valid writer and canonical behavior is preserved.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type {
  DatabaseMigration,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
} from "@uncutsql/core";

import { externalDeclarations } from "../src/database.ts";
import type { MigrationPlan } from "../src/index.ts";
import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  lowerMigration,
  MigrationPlanError,
  mysqlModel,
  schema,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";
import { modelRules, mysqlModelProfile } from "../src/model/profile.ts";

const schemaDocument = document(schema, trivia);
const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const modelOf = (text: string): DatabaseSchema =>
  run(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast)));

const written = (value: DatabaseSchema): string =>
  run(Effect.flatMap(fromDatabaseSchema(value), (ast) => schemaDocument.encode(ast)));

const defaults = {
  connection: { charset: "latin1", collation: "latin1_swedish_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

/** A valid external table model, declared spellings included. */
const base = (): DatabaseTable => ({
  columns: [
    {
      constraints: [{ kind: "NotNull", properties: {} }],
      dataType: { name: "int" },
      key: "id",
      name: "ID",
    },
    { constraints: [], dataType: { length: 10, name: "varchar" }, key: "v", name: "V" },
  ],
  constraints: [
    { kind: "PrimaryKey", properties: { columns: ["id"] } },
    { kind: "Unique", properties: { columns: ["v"] } },
  ],
  identity: { name: "t", schema: "app" },
  name: "t",
  options: {},
});

const modelWith = (tables: readonly DatabaseTable[]): DatabaseSchema => ({
  externals: { tables },
  namespaces: [],
  tables: [],
});

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/**
 * Runs an effect builder that must not throw at call time (canonical once threw synchronously
 * before its Effect existed), then returns the result.
 */
const callResult = (build: () => Effect.Effect<unknown, Error>) => {
  const box: { effect?: Effect.Effect<unknown, Error> } = {};
  assert.doesNotThrow(() => {
    box.effect = build();
  }, "the call threw synchronously instead of failing in the error channel");
  return run(Effect.result(box.effect!));
};

const fromResult = (model: DatabaseSchema) => callResult(() => fromDatabaseSchema(model));

const canonicalResult = (model: DatabaseSchema) =>
  callResult(() => canonicalDatabaseSchema(model, defaults));

/** A copy of `value` with an extra own key, as a JSON-restored caller would hand over. */
const withExtraKey = <T extends object>(value: T, key: string): T => ({ ...value, [key]: 1 });

/** Both writers refuse the model, in the error channel, with a message matching `pattern`. */
const refusedByBoth = (model: unknown, pattern: RegExp): void => {
  for (const result of [
    fromResult(model as DatabaseSchema),
    canonicalResult(model as DatabaseSchema),
  ]) {
    assert.ok(Result.isFailure(result), "the model is accepted");
    assert.ok(
      result.failure instanceof EncodeError || result.failure instanceof SchemaDiffError,
      `failed as ${result.failure.constructor.name}, not in the error channel`,
    );
    assert.match(result.failure.message, pattern);
  }
};

test("repeated folded columns within one key are refused, both key kinds, writer and canonical", () => {
  const repeated = (kind: "PrimaryKey" | "Unique"): DatabaseTable => ({
    ...base(),
    constraints: [{ kind, properties: { columns: ["id", "id"] } }],
  });
  for (const table of [repeated("PrimaryKey"), repeated("Unique")]) {
    refusedByBoth(modelWith([table]), /has a key naming the column id more than once/);
    refusedByBoth(json(modelWith([table])), /has a key naming the column id more than once/);
  }
  // The same column in two different keys is not a repetition within one key.
  const shared: DatabaseTable = {
    ...base(),
    constraints: [
      { kind: "PrimaryKey", properties: { columns: ["id"] } },
      { kind: "Unique", properties: { columns: ["id"] } },
    ],
  };
  assert.ok(Result.isSuccess(fromResult(modelWith([shared]))));
  assert.ok(Result.isSuccess(canonicalResult(modelWith([shared]))));
});

test("unknown own keys are refused at every level, over JSON-restored models", () => {
  const column = base().columns[0]!;
  const cases: readonly [string, unknown, RegExp][] = [
    [
      "container",
      {
        externals: { futureObjects: [], tables: [] },
        namespaces: [],
        tables: [],
      } as unknown as DatabaseSchema,
      /malformed externals: unknown key "futureObjects"/,
    ],
    ["table", modelWith([withExtraKey(base(), "futureField")]), /has an unknown key "futureField"/],
    [
      "identity",
      modelWith([{ ...base(), identity: withExtraKey(base().identity, "future") }]),
      /identity unsupported by the subset/,
    ],
    [
      "column",
      modelWith([{ ...base(), columns: [withExtraKey(column, "future"), base().columns[1]!] }]),
      /has a column with an unknown key "future"/,
    ],
    [
      "table constraint",
      modelWith([
        {
          ...base(),
          constraints: [
            withExtraKey({ kind: "PrimaryKey", properties: { columns: ["id"] } }, "future"),
          ],
        },
      ]),
      /has a constraint with an unknown key "future"/,
    ],
    [
      "column constraint",
      modelWith([
        {
          ...base(),
          columns: [
            {
              ...column,
              constraints: [withExtraKey({ kind: "NotNull", properties: {} }, "future")],
            },
            base().columns[1]!,
          ],
        },
      ]),
      /column ID has a constraint with an unknown key "future"/,
    ],
  ];
  for (const [what, model, pattern] of cases) {
    refusedByBoth(model, pattern);
    refusedByBoth(json(model), pattern);
    assert.ok(true, what);
  }
});

test("known optional fields keep their standing diagnostics", () => {
  refusedByBoth(
    modelWith([{ ...base(), comment: "hi" }]),
    /UnsupportedComment: Comment on table app\.t/,
  );
  refusedByBoth(
    modelWith([
      { ...base(), indexes: [{ key: "i", name: "i", terms: [], unique: false, where: null }] },
    ]),
    /has indexes, which a declaration cannot carry/,
  );
  refusedByBoth(
    modelWith([{ ...base(), options: { "mysql:charset": "utf8mb4" } }]),
    /has options, which a declaration cannot carry/,
  );
  refusedByBoth(
    modelWith([{ ...base(), identity: { catalog: "c", name: "t", schema: "app" } }]),
    /identity unsupported by the subset/,
  );
});

test("malformed shapes fail as EncodeError, never a defect, in fromSchema and canonical", () => {
  const column = base().columns[0]!;
  const shapes: readonly [string, unknown][] = [
    ["externals null", { externals: null, namespaces: [], tables: [] }],
    ["externals array", { externals: [], namespaces: [], tables: [] }],
    ["tables not an array", { externals: { tables: {} }, namespaces: [], tables: [] }],
    ["null table entry", { externals: { tables: [null] }, namespaces: [], tables: [] }],
    ["empty function record", { externals: { functions: [{}] }, namespaces: [], tables: [] }],
    [
      "function without signature",
      {
        externals: {
          functions: [{ definition: {}, identity: { name: "f", schema: "auth" }, name: "f" }],
        },
        namespaces: [],
        tables: [],
      },
    ],
    [
      "function without definition",
      {
        externals: {
          functions: [{ identity: { name: "f", schema: "auth" }, name: "f", signature: [] }],
        },
        namespaces: [],
        tables: [],
      },
    ],
    [
      "function identity not a record",
      {
        externals: { functions: [{ definition: {}, identity: "x", name: "f", signature: [] }] },
        namespaces: [],
        tables: [],
      },
    ],
    [
      "function with unknown key",
      {
        externals: {
          functions: [
            withExtraKey(
              { definition: {}, identity: { name: "f", schema: "auth" }, name: "f", signature: [] },
              "future",
            ),
          ],
        },
        namespaces: [],
        tables: [],
      },
    ],
    [
      "null column entry",
      { externals: { tables: [{ ...base(), columns: [null] }] }, namespaces: [], tables: [] },
    ],
    [
      "column constraints not an array",
      {
        externals: {
          tables: [{ ...base(), columns: [{ ...column, constraints: {} }, base().columns[1]!] }],
        },
        namespaces: [],
        tables: [],
      },
    ],
    [
      "commented table without identity",
      {
        externals: {
          tables: [{ columns: [], comment: "x", constraints: [], name: "t", options: {} }],
        },
        namespaces: [],
        tables: [],
      },
    ],
    ["enum without identity", { externals: { enums: [{}] }, namespaces: [], tables: [] }],
    ["extension without name", { externals: { extensions: [{}] }, namespaces: [], tables: [] }],
  ];
  for (const [what, model] of shapes) {
    for (const result of [
      fromResult(model as DatabaseSchema),
      canonicalResult(model as DatabaseSchema),
      fromResult(json(model) as DatabaseSchema),
      canonicalResult(json(model) as DatabaseSchema),
    ]) {
      assert.ok(Result.isFailure(result), `${what} is accepted`);
      assert.ok(
        result.failure instanceof EncodeError,
        `${what} failed as ${result.failure.constructor.name}: ${result.failure.message}`,
      );
      assert.match(result.failure.message, /malformed externals/, what);
    }
  }
});

test("unsupported external objects are refused by name in canonical too", () => {
  const fn = { definition: {}, identity: { name: "f", schema: "auth" }, name: "f", signature: [] };
  const cases: readonly [unknown, RegExp][] = [
    [
      { externals: { functions: [fn] }, namespaces: [], tables: [] },
      /External function auth\.f\(\) cannot be written: the MySQL subset has no external functions yet/,
    ],
    [
      { externals: { extensions: [{ name: "hstore" }] }, namespaces: [], tables: [] },
      /Extension hstore cannot be written: the MySQL subset has no extensions yet/,
    ],
    [
      {
        externals: {
          enums: [{ identity: { name: "s", schema: "app" }, name: "s", values: ["a"] }],
        },
        namespaces: [],
        tables: [],
      },
      /UnsupportedEnum: External enum app\.s cannot be written: the MySQL subset has no enum types yet/,
    ],
    [modelWith([{ ...base(), comment: "hi" }]), /UnsupportedComment: Comment on table app\.t/],
  ];
  for (const [model, pattern] of cases) {
    refusedByBoth(model, pattern);
    refusedByBoth(json(model), pattern);
  }
});

test("the gateway proves the declarations: core diagnostics and walk diagnostics fire in canonical too", () => {
  // An out-of-range type: the writer's fromDataType accepts it, the reparse walk refuses it.
  const varchar: DatabaseTable = {
    ...base(),
    columns: [
      { constraints: [], dataType: { length: 65536, name: "varchar" }, key: "v", name: "v" },
    ],
    constraints: [],
  };
  refusedByBoth(modelWith([varchar]), /VARCHAR length 65536 must be at most 65535/);
  // Duplicate declarations: core diagnostics, SchemaDiffError from fromSchema, carried into
  // canonical's EncodeError channel.
  const duplicates = modelWith([base(), base()]);
  const fromDuplicates = fromResult(duplicates);
  assert.ok(Result.isFailure(fromDuplicates));
  assert.ok(fromDuplicates.failure instanceof SchemaDiffError);
  assert.match(fromDuplicates.failure.message, /Duplicate table app\.t/);
  const canonicalDuplicates = canonicalResult(duplicates);
  assert.ok(Result.isFailure(canonicalDuplicates));
  assert.ok(canonicalDuplicates.failure instanceof EncodeError);
  assert.match(canonicalDuplicates.failure.message, /Duplicate table app\.t/);
  // An empty name: the identifier encoder refuses it during the proof's encode.
  refusedByBoth(
    modelWith([{ ...base(), identity: { name: "", schema: "app" }, name: "" }]),
    /non-empty string/,
  );
  // Case-colliding declarations: the MySQL walk's CaseMismatch diagnostic.
  refusedByBoth(
    {
      externals: {
        tables: [base(), { ...base(), identity: { name: "T", schema: "app" }, name: "T" }],
      },
      namespaces: [],
      tables: [],
    },
    /differ only by case/,
  );
  // An external table in a managed database: the scope check over the retained namespaces.
  const managed = {
    externals: { tables: [base()] },
    namespaces: [{ identity: { name: "app" }, name: "app", options: {} }],
    tables: [],
  };
  const fromManaged = fromResult(managed);
  assert.ok(Result.isFailure(fromManaged));
  assert.ok(fromManaged.failure instanceof SchemaDiffError);
  assert.match(fromManaged.failure.message, /managed schema app/);
  const canonicalManaged = canonicalResult(managed);
  assert.ok(Result.isFailure(canonicalManaged));
  assert.ok(canonicalManaged.failure instanceof EncodeError);
  assert.match(canonicalManaged.failure.message, /managed schema app/);
});

test("valid externals still write and omit exactly as before", () => {
  const model = modelOf(`DECLARE EXTERNAL TABLE ext.p (ID INT PRIMARY KEY, v VARCHAR(10) UNIQUE);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (ID));`);
  const text = written(model);
  assert.match(text, /^DECLARE EXTERNAL TABLE ext\.p \(/);
  assert.ok(text.indexOf("DECLARE EXTERNAL TABLE") < text.indexOf("CREATE TABLE"));
  assert.equal(written(json(model) as DatabaseSchema), text);
  const canonical = run(canonicalDatabaseSchema(model, defaults));
  assert.equal(canonical.externals, undefined);
  assert.deepEqual(
    run(canonicalDatabaseSchema(json(model) as DatabaseSchema, defaults)),
    canonical,
  );
  // Empty externals containers are no externals.
  for (const model2 of [
    { externals: {}, namespaces: [], tables: [] },
    { externals: { tables: [] }, namespaces: [], tables: [] },
  ] as DatabaseSchema[]) {
    assert.equal(written(model2), "");
    assert.equal(run(canonicalDatabaseSchema(model2, defaults)).externals, undefined);
  }
});

// Review turns 9-10: the case-aware external/namespace scope check. A managed namespace declared
// only with a different case spelling than an external table's database is a CaseMismatch before
// canonical omission — the diagnostic the S2a walk reports at the written declaration. Per turn
// 10 the check is canonical-only: fromSchema's full encode/reparse walk already reports it with
// all managed diagnostics, in its own channel and precedence, so the shared gateway does not
// return it early.

/** A managed namespace model entry, as `CREATE DATABASE` leaves it. */
const ns = (name: string): DatabaseNamespace => ({ identity: { name }, name, options: {} });

/** A model with managed namespaces and external tables, nothing else. */
const scoped = (
  namespaces: readonly DatabaseNamespace[],
  tables: readonly DatabaseTable[],
): DatabaseSchema => ({
  externals: { tables },
  namespaces: [...namespaces],
  tables: [],
});

/** The valid external table of `base`, under another schema and name. */
const named = (schema: string, name: string): DatabaseTable => ({
  ...base(),
  identity: { name, schema },
  name,
});

test("case-variant managed namespaces are refused before omission, both spelling directions (turn 9)", () => {
  const directions: readonly [DatabaseSchema, string][] = [
    [
      scoped([ns("App")], [base()]),
      "after: External table app.t refers to database app, declared as App: the spellings differ only by case",
    ],
    [
      scoped([ns("app")], [named("App", "t")]),
      "after: External table App.t refers to database App, declared as app: the spellings differ only by case",
    ],
  ];
  for (const [model, message] of directions) {
    for (const value of [model, json(model) as DatabaseSchema]) {
      const from = fromResult(value);
      assert.ok(Result.isFailure(from), "the model is accepted");
      // fromSchema keeps its full-walk channel (turn 10): the reparse walk's EncodeError, with
      // the same message the walk reports — the shared early return is reverted.
      assert.ok(from.failure instanceof EncodeError);
      assert.equal(from.failure.message, message);
      // Canonical carries the same message in its EncodeError channel, before omitting.
      const canonical = canonicalResult(value);
      assert.ok(Result.isFailure(canonical), "canonical omits the externals silently");
      assert.ok(canonical.failure instanceof EncodeError);
      assert.equal(canonical.failure.message, message);
    }
  }
});

test("the case check dedupes once per written schema in written order; exact matches stay phase D's (turn 9)", () => {
  // An exact match is phase D's ExternalInManagedNamespace, with no case line added.
  for (const result of [
    fromResult(scoped([ns("app")], [base()])),
    canonicalResult(scoped([ns("app")], [base()])),
  ]) {
    assert.ok(Result.isFailure(result), "the model is accepted");
    assert.match(result.failure.message, /is in managed schema app/);
    assert.doesNotMatch(result.failure.message, /spellings differ only by case/);
  }
  // One report per written schema spelling, at the first declaration in written order — app.t1,
  // although the model lists app.t2 first, as the walk reports it.
  const deduped = scoped([ns("App")], [named("app", "t2"), named("app", "t1")]);
  const message =
    "after: External table app.t1 refers to database app, declared as App: the spellings differ only by case";
  for (const value of [deduped, json(deduped) as DatabaseSchema]) {
    for (const result of [fromResult(value), canonicalResult(value)]) {
      assert.ok(Result.isFailure(result), "the model is accepted");
      assert.equal(result.failure.message, message);
    }
  }
  // Two written spellings of one case key are two written schemas: both are reported, in written
  // order, exactly as the walk reports them.
  const two = scoped([ns("App")], [named("app", "t1"), named("aPP", "t2")]);
  const twoMessage =
    "after: External table aPP.t2 refers to database aPP, declared as App: the spellings differ only by case\n" +
    "after: External table app.t1 refers to database app, declared as App: the spellings differ only by case";
  for (const result of [fromResult(two), canonicalResult(two)]) {
    assert.ok(Result.isFailure(result), "the model is accepted");
    assert.equal(result.failure.message, twoMessage);
  }
});

test("managed leniency is unchanged: the check reads only the external interaction (turn 9)", () => {
  // Duplicate or case-colliding managed namespaces without externals canonicalize as before, and
  // fromSchema keeps its standing managed diagnostics for them.
  for (const namespaces of [
    [ns("App"), ns("App")],
    [ns("App"), ns("app")],
  ]) {
    const model: DatabaseSchema = { namespaces, tables: [] };
    assert.ok(Result.isSuccess(canonicalResult(model)), "canonical tightened managed leniency");
    assert.ok(Result.isSuccess(canonicalResult(json(model) as DatabaseSchema)));
  }
  const duplicates = fromResult({ namespaces: [ns("App"), ns("App")], tables: [] });
  assert.ok(Result.isFailure(duplicates));
  assert.match(duplicates.failure.message, /Duplicate namespace/);
  const collision = fromResult({ namespaces: [ns("App"), ns("app")], tables: [] });
  assert.ok(Result.isFailure(collision));
  assert.match(collision.failure.message, /Databases App and app differ only by case/);
  // With a case-variant external, canonical refuses with the case wording only: no
  // duplicate-namespace diagnostic comes out of this external-only check.
  const duplicated = scoped([ns("App"), ns("App")], [base()]);
  for (const value of [duplicated, json(duplicated) as DatabaseSchema]) {
    const canonical = canonicalResult(value);
    assert.ok(Result.isFailure(canonical), "canonical omits the externals silently");
    assert.match(
      canonical.failure.message,
      /refers to database app, declared as App: the spellings differ only by case/,
    );
    assert.doesNotMatch(canonical.failure.message, /Duplicate namespace/);
  }
  // fromSchema keeps its full-walk diagnostics and precedence (turn 10): the managed
  // CaseCollision line precedes the external CaseMismatch, in the walk's EncodeError channel.
  const colliding = scoped([ns("App"), ns("app")], [named("APP", "t")]);
  const caseLine =
    "after: External table APP.t refers to database APP, declared as App: the spellings differ only by case";
  const from = fromResult(colliding);
  assert.ok(Result.isFailure(from));
  assert.ok(from.failure instanceof EncodeError);
  assert.equal(
    from.failure.message,
    "after: Databases App and app differ only by case: their meaning depends on lower_case_table_names\n" +
      caseLine,
  );
  // Canonical runs the limited check only: the external case line, the first spelling winning as
  // in the walk, and no managed CaseCollision line.
  const canonical = canonicalResult(colliding);
  assert.ok(Result.isFailure(canonical));
  assert.ok(canonical.failure instanceof EncodeError);
  assert.equal(canonical.failure.message, caseLine);
  // Doubly-invalid precedence is restored too: with duplicate managed namespaces fromSchema
  // reports its standing whole-model Duplicate namespace before any case diagnostic.
  const fromDuplicated = fromResult(duplicated);
  assert.ok(Result.isFailure(fromDuplicated));
  assert.ok(fromDuplicated.failure instanceof SchemaDiffError);
  assert.match(fromDuplicated.failure.message, /Duplicate namespace/);
});

test("a closed profile still refuses by name, without the case check (turn 9)", () => {
  const closed = mysqlModel({ supportsExternalTables: false });
  for (const value of [
    scoped([ns("App")], [base()]),
    json(scoped([ns("App")], [base()])) as DatabaseSchema,
  ]) {
    const result = run(Effect.result(closed.fromDatabaseSchema(value)));
    assert.ok(Result.isFailure(result), "the model is accepted");
    assert.ok(result.failure instanceof EncodeError);
    assert.equal(
      result.failure.message,
      "External table app.t cannot be written: the MySQL subset has no external objects yet",
    );
  }
});

test("fromSchema keeps the full walk's structured case diagnostics, both directions (turn 10)", () => {
  const directions: readonly [string, DatabaseSchema, readonly [string, string]][] = [
    [
      "CREATE DATABASE App; CREATE DATABASE app; DECLARE EXTERNAL TABLE APP.t (ID INT PRIMARY KEY);",
      scoped([ns("App"), ns("app")], [named("APP", "t")]),
      [
        "Databases App and app differ only by case: their meaning depends on lower_case_table_names",
        "External table APP.t refers to database APP, declared as App: the spellings differ only by case",
      ],
    ],
    [
      "CREATE DATABASE app; CREATE DATABASE App; DECLARE EXTERNAL TABLE aPP.t (ID INT PRIMARY KEY);",
      scoped([ns("app"), ns("App")], [named("aPP", "t")]),
      [
        "Databases app and App differ only by case: their meaning depends on lower_case_table_names",
        "External table aPP.t refers to database aPP, declared as app: the spellings differ only by case",
      ],
    ],
  ];
  for (const [text, model, messages] of directions) {
    // The walk's structured diagnostics: codes, not just messages.
    const walked = run(
      Effect.result(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast))),
    );
    assert.ok(Result.isFailure(walked), "the document is accepted");
    assert.ok(walked.failure instanceof SchemaDiffError);
    assert.deepEqual(
      walked.failure.diagnostics.map((diagnostic) => diagnostic.code),
      ["CaseCollision", "CaseMismatch"],
    );
    assert.deepEqual(
      walked.failure.diagnostics.map((diagnostic) => diagnostic.message),
      messages,
    );
    // fromSchema keeps that full-walk result in its own channel: EncodeError, both lines.
    const from = fromResult(model);
    assert.ok(Result.isFailure(from), "the model is accepted");
    assert.ok(from.failure instanceof EncodeError);
    assert.equal(from.failure.message, messages.map((message) => `after: ${message}`).join("\n"));
    // Canonical runs the limited check only: the external CaseMismatch line.
    const canonical = canonicalResult(model);
    assert.ok(Result.isFailure(canonical), "canonical omits the externals silently");
    assert.ok(canonical.failure instanceof EncodeError);
    assert.equal(canonical.failure.message, `after: ${messages[1]}`);
  }
});

test("malformed managed namespaces fail as EncodeError, never a defect, on every path (turn 10)", () => {
  const rules = modelRules(mysqlModelProfile);
  const gatewayResult = (model: unknown) =>
    callResult(() => externalDeclarations(rules, model as DatabaseSchema));
  const shapes: readonly [string, unknown, RegExp, RegExp][] = [
    [
      "null entry",
      [null],
      /malformed namespaces: a namespace entry is not a record/,
      /malformed namespaces: a namespace entry is not a record/,
    ],
    [
      "empty record",
      [{}],
      /malformed namespaces: a namespace identity is not a record/,
      /malformed namespaces: a namespace identity is not a record/,
    ],
    [
      "null identity",
      [{ identity: null, name: "App", options: {} }],
      /malformed namespaces: a namespace identity is not a record/,
      /malformed namespaces: a namespace identity is not a record/,
    ],
    [
      "primitive entry",
      [5],
      /malformed namespaces: a namespace entry is not a record/,
      /malformed namespaces: a namespace entry is not a record/,
    ],
    [
      "non-array",
      {},
      /declares its namespaces/,
      /malformed namespaces: "namespaces" is not an array/,
    ],
  ];
  for (const [what, namespaces, fromPattern, pattern] of shapes) {
    for (const model of [
      { namespaces, tables: [] },
      { externals: { tables: [base()] }, namespaces, tables: [] },
    ]) {
      for (const value of [model, json(model)]) {
        // Public from and canonical, and the direct gateway: all in the error channel, never a
        // defect, never a silent success.
        const from = fromResult(value as DatabaseSchema);
        assert.ok(Result.isFailure(from), `${what} is accepted by fromSchema`);
        assert.ok(from.failure instanceof EncodeError, `${what} defected in fromSchema`);
        assert.match(from.failure.message, fromPattern, what);
        for (const result of [canonicalResult(value as DatabaseSchema), gatewayResult(value)]) {
          assert.ok(Result.isFailure(result), `${what} is accepted`);
          assert.ok(
            result.failure instanceof EncodeError,
            `${what} failed as ${result.failure.constructor.name}: ${result.failure.message}`,
          );
          assert.match(result.failure.message, pattern, what);
        }
      }
    }
  }
  // A malformed entry beside a valid namespace is refused cleanly, not skipped into a case
  // report: [null, App] with external app.t refuses the namespaces, not the case variant.
  const mixed = { externals: { tables: [base()] }, namespaces: [null, ns("App")], tables: [] };
  for (const value of [mixed, json(mixed)]) {
    for (const result of [
      fromResult(value as DatabaseSchema),
      canonicalResult(value as DatabaseSchema),
      gatewayResult(value),
    ]) {
      assert.ok(Result.isFailure(result), "the model is accepted");
      assert.ok(result.failure instanceof EncodeError);
      assert.match(
        result.failure.message,
        /malformed namespaces: a namespace entry is not a record/,
      );
      assert.doesNotMatch(
        result.failure.message,
        /refers to database|spellings differ only by case/,
      );
    }
  }
  // Valid managed leniency passes the guard: case-colliding names and extra own keys are not
  // restricted, and every path treats the model as before.
  const lenient = { namespaces: [{ ...ns("App"), future: 1 }, ns("app")], tables: [] };
  assert.ok(Result.isSuccess(canonicalResult(lenient as DatabaseSchema)));
  assert.ok(Result.isSuccess(canonicalResult(json(lenient) as DatabaseSchema)));
  assert.ok(Result.isSuccess(gatewayResult(lenient)));
  const fromLenient = fromResult(lenient as DatabaseSchema);
  assert.ok(Result.isFailure(fromLenient));
  assert.doesNotMatch(fromLenient.failure.message, /malformed namespaces/);
  assert.match(fromLenient.failure.message, /Databases App and app differ only by case/);
});

// MYF-03 G1: lowering runs the same defensive gate on both models before its collectors, pins
// the shape error ahead of every plan diagnostic, and gates the external refusal by profile and
// kind — the function refusal and the closed-profile refusal stay distinct.

const lowerResult = (before: DatabaseSchema, after: DatabaseSchema) =>
  callResult(() => lowerMigration({ procedures: [] }, before, after));

test("lowering runs the defensive shape gate on both models before its collectors (MYF-03 G1)", () => {
  const managed = modelOf("CREATE TABLE t (a INT)");
  const shapes: readonly [string, unknown][] = [
    ["externals null", null],
    ["tables not an array", { tables: {} }],
    ["null table entry", { tables: [null] }],
    ["identity-less table", { tables: [{}] }],
    ["empty function record", { functions: [{}] }],
    ["enum without identity", { enums: [{}] }],
    ["extension without name", { extensions: [{}] }],
  ];
  for (const [what, externals] of shapes) {
    // The malformed model in the before position and in the after position alike.
    for (const [before, after] of [
      [{ ...managed, externals }, managed],
      [managed, { ...managed, externals }],
    ] as const) {
      const result = lowerResult(before as DatabaseSchema, after as DatabaseSchema);
      assert.ok(Result.isFailure(result), `${what} is accepted`);
      assert.ok(
        result.failure instanceof EncodeError,
        `${what} failed as ${result.failure.constructor.name}: ${result.failure.message}`,
      );
      assert.match(result.failure.message, /malformed externals/, what);
    }
  }
});

test("lowering pins the shape error ahead of every plan diagnostic (MYF-03 G1)", () => {
  // A reserved name would be a plan diagnostic; the malformed externals win as an EncodeError.
  const reserved = modelOf("CREATE TABLE __uncutsql_x (a INT)");
  const result = lowerResult(modelOf(""), {
    ...reserved,
    externals: { tables: [{}] },
  } as unknown as DatabaseSchema);
  assert.ok(Result.isFailure(result), "the model is accepted");
  assert.ok(result.failure instanceof EncodeError, result.failure.constructor.name);
  assert.match(result.failure.message, /malformed externals/);
  assert.doesNotMatch(result.failure.message, /__uncutsql_/);
});

test("lowering gates the external refusal by profile and kind (MYF-03 G1)", () => {
  const managed = modelOf("CREATE TABLE t (a INT)");
  // An external function is refused by name as a plan diagnostic, even under the open profile.
  const withFunction = {
    ...managed,
    externals: {
      functions: [
        { definition: {}, identity: { name: "f", schema: "auth" }, name: "f", signature: [] },
      ],
    },
  } as DatabaseSchema;
  const fnResult = lowerResult(managed, withFunction);
  assert.ok(Result.isFailure(fnResult), "the function is accepted");
  assert.ok(fnResult.failure instanceof MigrationPlanError, fnResult.failure.constructor.name);
  assert.deepEqual(
    fnResult.failure.diagnostics.map(({ code, table }) => ({ code, table })),
    [{ code: "UnsupportedExternal", table: { name: "f", schema: "auth" } }],
  );
  assert.match(fnResult.failure.diagnostics[0]!.message, /no external functions yet/);
  // An external table under the open profile proceeds to the strict validation: a value the
  // subset cannot write fails in the error channel, not as a plan diagnostic.
  const outOfBounds = {
    ...managed,
    externals: {
      tables: [
        {
          ...base(),
          columns: [
            {
              constraints: [],
              dataType: { length: 65536, name: "varchar" },
              key: "id",
              name: "ID",
            },
          ],
          constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
        },
      ],
    },
  } as DatabaseSchema;
  const oobResult = lowerResult(managed, outOfBounds);
  assert.ok(Result.isFailure(oobResult), "the out-of-bounds table is accepted");
  assert.ok(
    oobResult.failure instanceof EncodeError || oobResult.failure instanceof SchemaDiffError,
    oobResult.failure.constructor.name,
  );
  assert.ok(!(oobResult.failure instanceof MigrationPlanError), "refused as a plan diagnostic");
  assert.match(oobResult.failure.message, /VARCHAR length 65536 must be at most 65535/);
  // A valid external table lowers with no plan diagnostic and no statement.
  const valid = lowerResult(modelWith([base()]), modelWith([base()]));
  assert.ok(Result.isSuccess(valid), Result.isFailure(valid) ? valid.failure.message : "");
  assert.deepEqual((valid.success as MigrationPlan).statements, []);
});

test("lowering's identity gate is total for every field the registries read (MYF-03 G1 review)", () => {
  const managed = modelOf("CREATE TABLE t (a INT)");
  const modelWithIdentity = (identity: unknown): DatabaseSchema =>
    ({ ...managed, externals: { tables: [{ ...base(), identity }] } }) as unknown as DatabaseSchema;
  const lowerWith = (migration: DatabaseMigration, model: DatabaseSchema) =>
    callResult(() => lowerMigration(migration, model, model));
  const procedureBearing: DatabaseMigration = {
    procedures: [{ _tag: "DropTable", table: base() }],
  };
  const migrations: readonly [string, DatabaseMigration][] = [
    ["no procedures", { procedures: [] }],
    ["procedure-bearing", procedureBearing],
  ];
  // Object, null and numeric schemas fail as typed EncodeErrors — never a TypeError from a
  // registry fold — with and without procedures, the gate preceding every registry and every
  // procedure refusal.
  for (const [schemaLabel, schema] of [
    ["object", { bad: true }],
    ["null", null],
    ["numeric", 7],
  ] as const) {
    for (const [procedureLabel, migration] of migrations) {
      const model = modelWithIdentity({ name: "t", schema });
      assert.doesNotThrow(() => lowerWith(migration, model), `${schemaLabel} schema threw`);
      const result = lowerWith(migration, model);
      assert.ok(Result.isFailure(result), `${schemaLabel} schema, ${procedureLabel}: accepted`);
      assert.ok(
        result.failure instanceof EncodeError,
        `${schemaLabel} schema, ${procedureLabel}: ${result.failure.constructor.name}`,
      );
      assert.match(
        result.failure.message,
        /malformed externals: an external table identity has a schema that is not a string/,
        `${schemaLabel} schema, ${procedureLabel}`,
      );
    }
  }
  // An ill-typed catalog fails in the same gate, before any procedure refusal.
  for (const [procedureLabel, migration] of migrations) {
    const badCatalog = lowerWith(
      migration,
      modelWithIdentity({ catalog: { bad: true }, name: "t", schema: "app" }),
    );
    assert.ok(Result.isFailure(badCatalog), `catalog object, ${procedureLabel}: accepted`);
    assert.ok(badCatalog.failure instanceof EncodeError, badCatalog.failure.constructor.name);
    assert.match(
      badCatalog.failure.message,
      /malformed externals: an external table identity has a catalog that is not a string/,
    );
  }
  // A string catalog with no procedure reaches the writer's own typed refusal, so S3 writer
  // behavior is unchanged through lowering. The procedure-bearing migration is doubly invalid —
  // its DropTable targets the external table — and the procedure refusal precedes writer
  // validation by design; that precedence is pinned here so later changes cannot alter it.
  const stringCatalog = lowerWith(
    { procedures: [] },
    modelWithIdentity({ catalog: "c", name: "t", schema: "app" }),
  );
  assert.ok(Result.isFailure(stringCatalog), "catalog string, no procedures: accepted");
  assert.ok(stringCatalog.failure instanceof EncodeError, stringCatalog.failure.constructor.name);
  assert.match(
    stringCatalog.failure.message,
    /no catalog, a database and a name equal to the table name/,
  );
  const stringCatalogProcedure = lowerWith(
    procedureBearing,
    modelWithIdentity({ catalog: "c", name: "t", schema: "app" }),
  );
  assert.ok(
    Result.isFailure(stringCatalogProcedure),
    "catalog string, procedure-bearing: accepted",
  );
  assert.ok(
    stringCatalogProcedure.failure instanceof MigrationPlanError,
    stringCatalogProcedure.failure.constructor.name,
  );
  assert.match(stringCatalogProcedure.failure.message, /no procedure targets an external table/);
  // An ill-typed name keeps the gate's existing message.
  const badName = lowerWith({ procedures: [] }, modelWithIdentity({ name: 7, schema: "app" }));
  assert.ok(Result.isFailure(badName) && badName.failure instanceof EncodeError);
  assert.match(badName.failure.message, /no identity record with a name/);
});
