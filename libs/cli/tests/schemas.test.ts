import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Ajv } from "ajv";
import { Effect, Exit } from "effect";

import { prepareMigrationDecisions, resolveMigrationDecisions } from "@uncutsql/core";
import type {
  DatabaseSchema,
  DatabaseVirtualTable,
  TypeChangeSupport,
  VirtualTableAnswer,
} from "@uncutsql/core";

import { resolveStructuralConfig } from "../src/config.ts";
import { decodeRebaseDecisions, keptResolution } from "../src/rebase-decisions.ts";

const compile = (name: string) =>
  new Ajv({ strict: true }).compile(
    JSON.parse(readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url), "utf8")),
  );

test("config schema agrees with runtime on editor metadata and invalid options", async () => {
  const validate = compile("config");
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-schema-"));
  const mapper = { plugin: "mapper" };
  const generator = { mapper: "app", output: "./generated", plugin: "generator" };
  try {
    for (const [config, valid] of [
      [{}, true],
      [{ $schema: "./config.schema.json", dialect: "@uncutsql/sqlite", schema: "./db" }, true],
      [{ schema: "   " }, false],
      [{ $schema: 123 }, false],
      [{ schemas: "./db" }, false],
      [{ migrations: null }, false],
      [{ generators: {}, mappers: {} }, true],
      [{ managedSchemas: ["public"] }, true],
      [{ managedSchemas: ["App", "app", "public", " "] }, true],
      // Structurally valid: the dialect validates the required shape after load.
      [{ managedSchemas: [] }, true],
      [{ managedSchemas: ["app"] }, true],
      [{ managedSchemas: ["Public"] }, true],
      [{ managedSchemas: "public" }, false],
      [{ managedSchemas: ["public", ""] }, false],
      [{ managedSchemas: ["public", 1] }, false],
      [{ managedSchemas: ["public", "app", "app"] }, false],
      [
        {
          generators: { sample: { ...generator, options: false } },
          mappers: { app: { ...mapper, options: [null, { custom: true }] } },
        },
        true,
      ],
      [{ mappers: [] }, false],
      [{ mappers: { "  ": mapper } }, false],
      [{ mappers: { app: null } }, false],
      [{ mappers: { app: {} } }, false],
      [{ mappers: { app: { plugin: " " } } }, false],
      [{ mappers: { app: { ...mapper, extra: 0 } } }, false],
      ...[
        null,
        { "": generator },
        { sample: [] },
        { sample: { mapper: "app", output: "out" } },
        { sample: { output: "out", plugin: "generator" } },
        { sample: { mapper: "app", plugin: "generator" } },
        { sample: { ...generator, plugin: 1 } },
        { sample: { ...generator, mapper: "\t" } },
        { sample: { ...generator, output: " " } },
        { sample: { ...generator, extra: true } },
      ].map((generators) => [{ generators, mappers: { app: mapper } }, false] as const),
    ] as const) {
      assert.equal(validate(config), valid, JSON.stringify(validate.errors));
      writeFileSync(join(cwd, "uncutsql.config.json"), JSON.stringify(config));
      // The JSON schema describes structure only, so it agrees with the structural resolution.
      // The default resolveConfig additionally validates the dialect-required shape after loading
      // the selected dialect (see config.test.ts).
      if (valid) {
        await Effect.runPromise(resolveStructuralConfig({}, cwd));
      } else {
        await assert.rejects(Effect.runPromise(resolveStructuralConfig({}, cwd)));
      }
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

test("decisions schema validates generated snapshots and editable resolutions", () => {
  const validate = compile("decisions");
  const model = (key: string): DatabaseSchema => ({
    tables: [
      {
        columns: [
          { constraints: [], dataType: { args: [null, 1, true], name: "TEXT" }, key, name: key },
        ],
        constraints: [{ kind: "fixture", properties: { nested: { values: [false] } } }],
        identity: { name: "users" },
        indexes: [{ key: "idx", name: "idx", terms: [key], unique: false, where: null }],
        name: "users",
        options: {},
      },
    ],
    triggers: [
      {
        definition: { actions: [key] },
        identity: { name: "log" },
        name: "log",
        target: { name: "users" },
      },
    ],
  });
  const before = model("old");
  const after = model("new");
  const pending = { kind: "generate", ...Effect.runSync(prepareMigrationDecisions(before, after)) };
  assert.equal(validate(pending), true, JSON.stringify(validate.errors));
  // Another kind, or none, is refused (ADR 0045 Decision 5).
  const { kind: _kind, ...unkinded } = pending;
  assert.equal(validate(unkinded), false);
  assert.equal(validate({ ...pending, kind: "finalize" }), false);
  for (const resolution of [
    { action: "drop_if_empty" },
    { action: "drop" },
    { action: "migrate" },
    { action: "rename", target: "new" },
  ]) {
    const answered = {
      $schema: "./decisions.schema.json",
      ...pending,
      decisions: pending.decisions.map((item) => ({ ...item, resolution })),
    };
    assert.equal(validate(answered), true, JSON.stringify(validate.errors));
    Effect.runSync(resolveMigrationDecisions(before, after, answered));
  }
  for (const resolution of [
    { action: "rename" },
    { action: "drop", target: "new" },
    { action: "other" },
    null,
    {},
    { action: "pending", target: "new" },
    { action: "rename", target: 1 },
    { action: "drop", extra: true },
    { action: "migrate", target: "new" },
  ]) {
    assert.equal(
      validate({
        ...pending,
        decisions: pending.decisions.map((item) => ({ ...item, resolution })),
      }),
      false,
    );
  }
  assert.equal(validate({ ...pending, version: 2 }), false);
  assert.equal(validate({ ...pending, before: { tables: [{}] } }), false);
  const removed = {
    kind: "generate",
    ...Effect.runSync(prepareMigrationDecisions(before, { tables: [] })),
  };
  assert.equal(validate(removed), true, JSON.stringify(validate.errors));
  assert.equal(
    validate({
      ...removed,
      decisions: removed.decisions.map((item) => ({
        ...item,
        resolution: { action: "rename", target: "new" },
      })),
    }),
    false,
  );
});

test("decisions schema validates enum and value questions", () => {
  const validate = compile("decisions");
  const model = (name: string, value: string): DatabaseSchema => ({
    enums: [{ identity: { name }, name, values: [value] }],
    tables: [],
  });
  const pending = {
    kind: "generate",
    ...Effect.runSync(prepareMigrationDecisions(model("status", "a"), model("state", "b"))),
  };
  const answered = (resolution: unknown, extra: object = {}) => ({
    ...pending,
    decisions: pending.decisions.map((item) => ({ ...item, ...extra, resolution })),
  });
  assert.equal(validate(pending), true, JSON.stringify(validate.errors));
  for (const resolution of [{ action: "drop" }, { action: "rename", target: "state" }]) {
    assert.equal(validate(answered(resolution)), true, JSON.stringify(validate.errors));
    assert.equal(validate(answered(resolution, { value: "a" })), true);
  }
  assert.equal(validate(answered({ action: "drop_if_empty" })), false);
  assert.equal(validate(answered({ action: "migrate" })), false);
  assert.equal(validate(answered({ action: "migrate" }, { value: "a" })), true);
  assert.equal(validate(answered({ action: "migrate", target: "b" }, { value: "a" })), false);
  assert.equal(validate(answered({ action: "drop_if_empty" }, { value: "a" })), false);
  // Only a label is asked about without a candidate.
  assert.equal(validate(answered({ action: "migrate" }, { candidates: [], value: "a" })), true);
  assert.equal(validate(answered({ action: "drop" }, { candidates: [] })), false);
  assert.equal(validate(answered({ action: "drop" }, { table: { name: "t" } })), false);
  assert.equal(validate(answered({ action: "drop" }, { column: "a" })), false);
});

test("decisions schema validates type and attribute questions", () => {
  const validate = compile("decisions");
  const type = { name: "pt", schema: "public" };
  const document = (...decisions: object[]) => ({
    after: { tables: [] },
    before: { tables: [] },
    decisions: decisions.map((item) => ({
      candidates: ["vec"],
      id: "id",
      question: "Drop it, or rename it?",
      resolution: { action: "pending" },
      type,
      ...item,
    })),
    kind: "generate",
    version: 1,
  });
  // A removed type and a removed attribute: drop or rename, never migrate or drop_if_empty.
  for (const extra of [{}, { attribute: "label" }]) {
    assert.equal(validate(document(extra)), true, JSON.stringify(validate.errors));
    for (const resolution of [{ action: "drop" }, { action: "rename", target: "vec" }]) {
      assert.equal(validate(document({ ...extra, resolution })), true);
    }
    for (const resolution of [
      { action: "migrate" },
      { action: "drop_if_empty" },
      { action: "rename" },
    ]) {
      assert.equal(validate(document({ ...extra, resolution })), false);
    }
    assert.equal(validate(document({ ...extra, table: { name: "t" } })), false);
    assert.equal(validate(document({ ...extra, column: "c" })), false);
    assert.equal(validate(document({ ...extra, enum: type })), false);
  }
  // The type itself is asked only with a rename to choose; an attribute names its type.
  assert.equal(validate(document({ candidates: [] })), false);
  assert.equal(validate(document({ attribute: "label", candidates: [] })), true);
  assert.equal(validate(document({ type: undefined })), false);
  // Entries without a type keep their shape.
  assert.equal(validate(document({ table: type, type: undefined })), true);
  assert.equal(validate(document({ attribute: "a", table: type, type: undefined })), false);
});

test("decisions schema enforces type-change kind and resolution pairs", () => {
  const validate = compile("decisions");
  const item = { column: "c", id: "change", question: "Convert t.c?", table: { name: "t" } };
  const document = (kind: string, resolution: unknown, extra: object = {}) => ({
    after: { tables: [] },
    before: { tables: [] },
    decisions: [{ ...item, kind, resolution, ...extra }],
    kind: "generate",
    version: 1,
  });
  const loss = "type_change_loss";
  const failure = "type_change_failure";
  for (const [kind, resolution, valid] of [
    [loss, { action: "pending" }, true],
    [loss, { action: "guard" }, true],
    [loss, { action: "accept_loss" }, true],
    [loss, { action: "migrate" }, true],
    [failure, { action: "migrate" }, true],
    [failure, { action: "migrate", fallback: { literal: 7 } }, false],
    [failure, { action: "pending" }, true],
    [failure, { action: "accept_failure" }, true],
    ...[null, true, 7, "unknown", [7], { key: "value" }].map(
      (literal) => [failure, { fallback: { literal } }, true] as const,
    ),
    [loss, { action: "accept_failure" }, false],
    [loss, { fallback: { literal: null } }, false],
    [failure, { action: "guard" }, false],
    [failure, { action: "accept_loss" }, false],
    [failure, { action: "drop" }, false],
    [failure, { fallback: {} }, false],
    [failure, { fallback: { extra: true, literal: 7 } }, false],
    [failure, { action: "accept_failure", fallback: { literal: 7 } }, false],
    ["unknown", { action: "pending" }, false],
  ] as const) {
    assert.equal(validate(document(kind, resolution)), valid, JSON.stringify(validate.errors));
  }
  assert.equal(validate(document(loss, { action: "guard" }, { candidates: [] })), false);
  assert.equal(validate(document(loss, { action: "guard" }, { column: undefined })), false);
});

test("decisions schema validates virtual table questions", () => {
  const validate = compile("decisions");
  const all: VirtualTableAnswer[] = ["copy", "drop", "drop_if_empty", "migrate", "rebuild"];
  // The fake hook of core's virtual table tests: the answers, and whether a rename is offered.
  const hook = (answers: VirtualTableAnswer[], renames = false): TypeChangeSupport => ({
    classify: () => undefined,
    conversionKind: () => "explicit",
    displayTypes: () => ({ source: "", target: "" }),
    validateFallback: () => undefined,
    virtualTables: { answers: () => answers, recreated: () => [], renames: () => renames },
  });
  const virtual = (name: string, argument: string): DatabaseVirtualTable => ({
    columns: [
      { key: "body", name: "body" },
      { hidden: true, key: "rank", name: "rank" },
    ],
    definition: { arguments: [argument] },
    identity: { name, schema: "main" },
    module: "fts5",
    name,
  });
  const model = (
    virtualTables: DatabaseVirtualTable[],
    tables: DatabaseSchema["tables"] = [],
  ): DatabaseSchema => ({ tables, virtualTables });
  const generate = (
    before: DatabaseSchema,
    after: DatabaseSchema,
    support?: TypeChangeSupport,
  ) => ({
    kind: "generate",
    ...Effect.runSync(prepareMigrationDecisions(before, after, support)),
  });
  const withResolution = (
    resolution: object,
    document: { readonly decisions: readonly object[] },
  ) => ({
    ...document,
    decisions: document.decisions.map((item) => ({ ...item, resolution })),
  });

  // A changed virtual table: every answer the hook offers is valid and accepted by core.
  const changedBefore = model([virtual("docs", "old")]);
  const changedAfter = model([virtual("docs", "new")]);
  const pending = generate(changedBefore, changedAfter, hook(all));
  assert.equal(validate(pending), true, JSON.stringify(validate.errors));
  for (const action of all) {
    const answered = withResolution({ action }, pending);
    assert.equal(validate(answered), true, JSON.stringify(validate.errors));
    Effect.runSync(resolveMigrationDecisions(changedBefore, changedAfter, answered, hook(all)));
  }
  // A changed table has no rename candidate, and copy takes no target.
  assert.equal(validate(withResolution({ action: "rename", target: "new" }, pending)), false);
  assert.equal(validate(withResolution({ action: "copy", target: "new" }, pending)), false);
  assert.equal(validate(withResolution({ action: "other" }, pending)), false);
  assert.equal(
    validate({
      ...pending,
      decisions: pending.decisions.map((item) => ({ ...item, answers: ["other"] })),
    }),
    false,
  );

  // A removed virtual table with a rename candidate: drop and rename take the target.
  const removedBefore = model([virtual("docs", "old")]);
  const removedAfter = model([virtual("new", "old")]);
  const removed = generate(removedBefore, removedAfter, hook(all, true));
  assert.equal(validate(removed), true, JSON.stringify(validate.errors));
  for (const resolution of [{ action: "drop" }, { action: "rename", target: "new" }]) {
    const answered = withResolution(resolution, removed);
    assert.equal(validate(answered), true, JSON.stringify(validate.errors));
    Effect.runSync(
      resolveMigrationDecisions(removedBefore, removedAfter, answered, hook(all, true)),
    );
  }
  assert.equal(validate(withResolution({ action: "rename" }, removed)), false);

  // An ordinary removed table keeps its answers: copy and rebuild are refused.
  const table = {
    columns: [{ constraints: [], dataType: "int", key: "id", name: "id" }],
    constraints: [],
    identity: { name: "users", schema: "main" },
    name: "users",
    options: {},
  };
  const ordinary = generate(model([], [table]), model([]));
  assert.equal(validate(withResolution({ action: "drop" }, ordinary)), true);
  assert.equal(validate(withResolution({ action: "copy" }, ordinary)), false);
  assert.equal(validate(withResolution({ action: "rebuild" }, ordinary)), false);

  // answers belong to a virtual table question without a column, and to no enum or type question.
  assert.equal(
    validate({
      ...pending,
      decisions: pending.decisions.map((item) => ({ ...item, column: "id" })),
    }),
    false,
  );
  const enumQuestion = generate(
    { enums: [{ identity: { name: "status" }, name: "status", values: ["a"] }], tables: [] },
    { enums: [{ identity: { name: "state" }, name: "state", values: ["b"] }], tables: [] },
  );
  assert.equal(validate(enumQuestion), true, JSON.stringify(validate.errors));
  assert.equal(
    validate({
      ...enumQuestion,
      decisions: enumQuestion.decisions.map((item) => ({ ...item, answers: ["drop"] })),
    }),
    false,
  );
  const typeQuestion = {
    after: { tables: [] },
    before: { tables: [] },
    decisions: [
      {
        candidates: ["vec"],
        id: "id",
        question: "Drop it, or rename it?",
        resolution: { action: "pending" },
        type: { name: "pt", schema: "public" },
      },
    ],
    kind: "generate",
    version: 1,
  };
  assert.equal(validate(typeQuestion), true, JSON.stringify(validate.errors));
  assert.equal(
    validate({ ...typeQuestion, decisions: [{ ...typeQuestion.decisions[0], answers: ["drop"] }] }),
    false,
  );

  // A snapshot virtual table needs a module, takes no unknown property and marks hidden only as true.
  const snapshot = {
    columns: [{ hidden: true, key: "rank", name: "rank" }],
    definition: { arguments: ["old"] },
    identity: { name: "docs", schema: "main" },
    module: "fts5",
    name: "docs",
  };
  const { module: _module, ...noModule } = snapshot;
  const withSnapshot = (item: object) => ({
    ...pending,
    before: { tables: [], virtualTables: [item] },
  });
  assert.equal(validate(withSnapshot(snapshot)), true, JSON.stringify(validate.errors));
  assert.equal(validate(withSnapshot(noModule)), false);
  assert.equal(validate(withSnapshot({ ...snapshot, extra: true })), false);
  assert.equal(
    validate(
      withSnapshot({ ...snapshot, columns: [{ hidden: false, key: "rank", name: "rank" }] }),
    ),
    false,
  );
});

test("action completion offers column choices before a target exists and offers table renames when targets exist", async () => {
  const { getLanguageService } = await import("vscode-json-languageservice");
  const { TextDocument } = await import("vscode-languageserver-textdocument");
  const schema = JSON.parse(
    readFileSync(new URL("../schemas/decisions.schema.json", import.meta.url), "utf8"),
  );
  const service = getLanguageService({});
  service.configure({
    schemas: [
      { fileMatch: ["*.json"], schema, uri: "https://uncutsql.test/decisions.schema.json" },
    ],
  });
  const base = {
    after: { tables: [] },
    before: { tables: [] },
    decisions: [
      {
        candidates: ["new"],
        column: "old",
        id: "fixture",
        question: "Drop or rename?",
        resolution: { action: "pending" },
        table: { name: "t" },
      },
    ],
    kind: "generate",
    version: 1,
  };
  for (const [column, candidates] of [
    ["old", ["new"]],
    ["old", []],
    [undefined, []],
    [undefined, ["new_table"]],
  ] as const) {
    for (const value of ['"|pending"', "|", '"|rename"']) {
      const source = JSON.stringify({
        ...base,
        decisions: base.decisions.map((item) => ({ ...item, candidates, column })),
      }).replace('"pending"', value);
      const offset = source.indexOf("|");
      const document = TextDocument.create(
        "file:///review.json",
        "json",
        1,
        source.replace("|", ""),
      );
      const completion = await service.doComplete(
        document,
        document.positionAt(offset),
        service.parseJSONDocument(document),
      );
      const labels = completion!.items.map((item) => item.label);
      for (const action of ["pending", "drop_if_empty", "drop", "migrate"]) {
        assert.ok(labels.includes(JSON.stringify(action)), JSON.stringify(labels));
      }
      assert.equal(labels.includes('"rename"'), candidates.length > 0, JSON.stringify(labels));
      assert.equal(labels.includes('"copy"'), false, JSON.stringify(labels));
      assert.equal(labels.includes('"rebuild"'), false, JSON.stringify(labels));
    }
  }
  // An entry with answers and no column offers the answers that the schema allows.
  for (const candidates of [[], ["new"]]) {
    const source = JSON.stringify({
      ...base,
      decisions: base.decisions.map((item) => ({
        ...item,
        answers: ["copy", "drop", "rebuild"],
        candidates,
        column: undefined,
      })),
    }).replace('"pending"', '"|pending"');
    const offset = source.indexOf("|");
    const document = TextDocument.create("file:///review.json", "json", 1, source.replace("|", ""));
    const completion = await service.doComplete(
      document,
      document.positionAt(offset),
      service.parseJSONDocument(document),
    );
    const labels = completion!.items.map((item) => item.label);
    for (const action of ["copy", "drop", "rebuild"]) {
      assert.ok(labels.includes(JSON.stringify(action)), JSON.stringify(labels));
    }
  }
});

test("finalize decisions schema validates the file the CLI writes", () => {
  const validate = compile("finalize-decisions");
  const key = `${"a".repeat(64)}.1`;
  const entry = (resolution: unknown, extra: object = {}) => ({
    file: "up",
    key,
    question: "statement 1 of draft.up.sql deletes rows of `a` on every row",
    resolution,
    ...extra,
  });
  const document = (decisions: unknown[], extra: object = {}) => ({
    $schema: "./finalize-decisions.schema.json",
    decisions,
    kind: "finalize",
    version: 1,
    ...extra,
  });
  for (const [value, valid] of [
    [document([]), true],
    [document([entry({ action: "pending" }), entry({ action: "accept" }, { file: "down" })]), true],
    [document([entry({ action: "drop" })]), false],
    [document([entry({ action: "accept", target: "x" })]), false],
    [document([entry({})]), false],
    [document([entry({ action: "accept" }, { file: "other" })]), false],
    [document([entry({ action: "accept" }, { key: "nothash.1" })]), false],
    [document([entry({ action: "accept" }, { extra: 1 })]), false],
    [document([], { kind: "generate" }), false],
    [document([], { version: 2 }), false],
    [{ decisions: [], version: 1 }, false],
    [{ $schema: "x", kind: "finalize", version: 1 }, false],
  ] as const) {
    assert.equal(validate(value), valid, JSON.stringify([value, validate.errors]));
  }
});

test("rebase decisions schema agrees with the decoder", () => {
  const validate = compile("rebase");
  const document = (code: string, resolution: object) => ({
    $schema: "./rebase.schema.json",
    decisions: [
      { code, id: "abc/1", message: "m", migration: "000002.up.sql", resolution, statement: 1 },
    ],
    onto: "def",
    version: 1,
  });
  for (const [code, resolution, valid] of [
    ["UndeclaredColumn", { action: "pending" }, true],
    ["UndeclaredColumn", { action: "retarget", target: "y" }, true],
    ["DuplicateTable", { action: "skip" }, true],
    ["UndeclaredColumn", { action: "retarget" }, false],
    ["UndeclaredColumn", { action: "skip", target: "y" }, false],
    ["UndeclaredColumn", { action: "regenerate" }, true],
    ["DuplicateTable", { action: "regenerate" }, true],
    ["UndeclaredColumn", { action: "regenerate", from: "000002.up.sql" }, false],
  ] as const) {
    const value = document(code, resolution);
    assert.equal(validate(value), valid, JSON.stringify(resolution));
    if (valid) {
      assert.ok(Exit.isSuccess(Effect.runSyncExit(decodeRebaseDecisions(value))));
    } else {
      assert.ok(Exit.isFailure(Effect.runSyncExit(decodeRebaseDecisions(value))));
    }
  }
  assert.equal(validate(document("DuplicateTable", { action: "retarget", target: "y" })), false);

  const from = "000002.up.sql";
  for (const side of ["up", "down"]) {
    const concurrent = {
      code: "Concurrent",
      id: `abc/${side}/def.1/concurrent`,
      message: "m",
      migration: from,
      statement: 1,
    };
    for (const [resolution, valid] of [
      [{ action: "pending" }, true],
      [{ action: "keep" }, true],
      [{ action: "skip" }, true],
      [{ action: "regenerate" }, false],
      [{ action: "retarget", target: "y" }, false],
      [{ action: "keep", target: "y" }, false],
    ] as const) {
      const value = { decisions: [{ ...concurrent, resolution }], onto: "def", version: 1 };
      assert.equal(validate(value), valid, JSON.stringify(value));
      if (valid) {
        assert.ok(Exit.isSuccess(Effect.runSyncExit(decodeRebaseDecisions(value))));
      } else {
        assert.ok(Exit.isFailure(Effect.runSyncExit(decodeRebaseDecisions(value))));
      }
    }
  }
  for (const [resolution, valid] of [
    [{ action: "pending" }, true],
    [{ action: "keep" }, true],
    [{ action: "skip" }, true],
    // Whether a finding is Undeclared<Kind> is not in the document: rebase checks it.
    [{ action: "retarget", target: "y" }, true],
    [{ action: "retarget" }, false],
    [{ action: "regenerate" }, false],
    [{ action: "keep", target: "y" }, false],
  ] as const) {
    const analysis = {
      code: "Analysis",
      id: "abc/up/def.1/analysis",
      message: "m",
      migration: from,
      resolution,
      statement: 1,
    };
    const value = { decisions: [analysis], onto: "def", version: 1 };
    assert.equal(validate(value), valid, JSON.stringify(value));
    if (valid) {
      assert.ok(Exit.isSuccess(Effect.runSyncExit(decodeRebaseDecisions(value))));
    } else {
      assert.ok(Exit.isFailure(Effect.runSyncExit(decodeRebaseDecisions(value))));
    }
  }
  const kept = {
    decisions: [
      {
        code: "Analysis",
        id: "abc/up/def.1/analysis",
        message: "m",
        migration: from,
        resolution: { action: "retarget" as const, target: "y" },
        statement: 1,
      },
    ],
    onto: "def",
    version: 1 as const,
  };
  const pending = { ...kept.decisions[0]!, resolution: { action: "pending" as const } };
  assert.deepEqual(
    keptResolution(kept, pending, "UndeclaredColumn"),
    kept.decisions[0]!.resolution,
  );
  assert.deepEqual(keptResolution(kept, pending), { action: "pending" });
  assert.equal(validate(document("DuplicateTable", { action: "keep" })), false);
  assert.ok(
    Exit.isFailure(
      Effect.runSyncExit(decodeRebaseDecisions(document("DuplicateTable", { action: "keep" }))),
    ),
  );

  const parse = { code: "ParseError", id: "abc/parse", message: "m", migration: from };
  const final = { code: "FinalCheck", id: "final", message: "m" };
  for (const [decision, resolution, valid] of [
    [parse, { action: "pending" }, true],
    [parse, { action: "regenerate" }, true],
    [parse, { action: "skip" }, false],
    [{ ...parse, statement: 1 }, { action: "pending" }, false],
    [final, { action: "pending" }, true],
    [final, { action: "regenerate", from }, true],
    [final, { action: "regenerate" }, false],
    [final, { action: "skip" }, false],
    [{ ...final, migration: from }, { action: "pending" }, false],
  ] as const) {
    const value = { decisions: [{ ...decision, resolution }], onto: "def", version: 1 };
    assert.equal(validate(value), valid, JSON.stringify(value));
    if (valid) {
      assert.ok(Exit.isSuccess(Effect.runSyncExit(decodeRebaseDecisions(value))));
    } else {
      assert.ok(Exit.isFailure(Effect.runSyncExit(decodeRebaseDecisions(value))));
    }
  }
});
