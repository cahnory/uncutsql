import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  mergeMigrationDecisions,
  MigrationDecisionError,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "../src/index.ts";
import type { DatabaseSchema, MigrationDecision } from "../src/index.ts";
const onTable = (decision: MigrationDecision) => {
  assert.ok(!("enum" in decision) && !("type" in decision));
  return decision;
};
const model = (names: string[], type = "TEXT"): DatabaseSchema => ({
  tables: [
    {
      columns: names.map((name) => ({ constraints: [], dataType: type, key: name, name })),
      constraints: [],
      identity: { catalog: "main", name: "t" },
      name: "t",
      options: {},
    },
  ],
});
const before = model(["old"]),
  after = model(["new"], "INTEGER");
const prepare = () => Effect.runSync(prepareMigrationDecisions(before, after));
const failure = (input?: unknown) => {
  const result = Effect.runSync(Effect.result(resolveMigrationDecisions(before, after, input)));
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof MigrationDecisionError);
  return result.failure;
};
test("ambiguities remain unresolved until explicit drop or rename choices", () => {
  assert.equal(failure().pending.decisions.length, 1);
  const pending = prepare();
  assert.deepEqual(pending.decisions[0]!.candidates, ["new"]);
  assert.deepEqual(pending.decisions[0]!.resolution, { action: "pending" });
  for (const resolution of [{ action: "drop" }, { action: "rename", target: "new" }]) {
    const resolved = Effect.runSync(
      resolveMigrationDecisions(before, after, {
        ...pending,
        decisions: pending.decisions.map((item) => ({ ...item, resolution })),
      }),
    );
    const change = resolved.diff.changes[0]!;
    assert.equal(change._tag, "TableChanged");
    if (change._tag !== "TableChanged") {
      throw new Error("Expected table change");
    }
    assert.deepEqual(
      change.changes.map((item) => item._tag),
      resolution.action === "drop" ? ["ColumnRemoved", "ColumnAdded"] : ["ColumnRenamed"],
    );
    if (change.changes[0]!._tag === "ColumnRenamed") {
      assert.deepEqual(change.changes[0]!.fields, ["dataType"]);
    }
  }
});
test("decisions reject stale, missing, duplicated and invalid resolutions", () => {
  const pending = prepare(),
    first = pending.decisions[0]!;
  for (const document of [
    null,
    {},
    { ...pending, before: model(["different"]) },
    { ...pending, decisions: [] },
    pending,
    { ...pending, decisions: [{ ...first, resolution: { action: "rename", target: "missing" } }] },
    {
      ...pending,
      decisions: [
        { ...first, resolution: { action: "drop" } },
        { ...first, resolution: { action: "drop" } },
      ],
    },
    { ...pending, decisions: [{ ...first, id: "unknown", resolution: { action: "drop" } }] },
    { ...pending, decisions: [{ ...first, column: "other", resolution: { action: "drop" } }] },
  ]) {
    failure(document);
  }
  for (const resolution of [
    null,
    {},
    { action: "pending" },
    { action: "rename" },
    { action: "drop", target: "new" },
    { action: "rename", extra: true, target: "new" },
    { action: "other" },
    { _tag: "Drop" },
  ]) {
    failure({ ...pending, decisions: [{ ...first, resolution }] });
  }
  assert.match(failure(pending).message, /Unresolved decision/);
  const a = model(["a", "b"]),
    b = model(["x"]);
  const doc = Effect.runSync(prepareMigrationDecisions(a, b));
  assert.ok(
    Result.isFailure(
      Effect.runSync(
        Effect.result(
          resolveMigrationDecisions(a, b, {
            ...doc,
            decisions: doc.decisions.map((item) => ({
              ...item,
              resolution: { action: "rename", target: "x" },
            })),
          }),
        ),
      ),
    ),
  );
});
test("table drops require consent but additions need no decisions", () => {
  const empty = { tables: [] };
  assert.equal(
    Effect.runSync(resolveMigrationDecisions(empty, before)).decisions.decisions.length,
    0,
  );
  const doc = Effect.runSync(prepareMigrationDecisions(before, empty));
  assert.equal(onTable(doc.decisions[0]!).column, undefined);
  assert.ok(
    Result.isFailure(Effect.runSync(Effect.result(resolveMigrationDecisions(before, empty)))),
  );
  assert.equal(
    Effect.runSync(
      resolveMigrationDecisions(before, empty, {
        ...doc,
        decisions: doc.decisions.map((item) => ({ ...item, resolution: { action: "drop" } })),
      }),
    ).diff.changes[0]!._tag,
    "TableRemoved",
  );
});

test("mixed rename/drop decisions retain other additions and accompanying constraint changes", () => {
  const a = model(["old_a", "old_b"]);
  const b: DatabaseSchema = {
    ...model(["new_a", "new_b"], "INTEGER"),
    tables: model(["new_a", "new_b"], "INTEGER").tables.map((table) => ({
      ...table,
      columns: table.columns.map((column) => ({
        ...column,
        constraints: [{ kind: "NotNull", properties: {} }],
      })),
    })),
  };
  const doc = Effect.runSync(prepareMigrationDecisions(a, b));
  const resolved = Effect.runSync(
    resolveMigrationDecisions(a, b, {
      ...doc,
      decisions: doc.decisions.map((item) => ({
        ...item,
        resolution:
          onTable(item).column === "old_a"
            ? { action: "rename", target: "new_a" }
            : { action: "drop" },
      })),
    }),
  );
  const change = resolved.diff.changes[0]!;
  if (change._tag !== "TableChanged") {
    throw new Error("Expected altered table");
  }
  assert.deepEqual(
    change.changes.map((item) => item._tag),
    ["ColumnRenamed", "ColumnRemoved", "ColumnAdded"],
  );
  const rename = change.changes[0]!;
  if (rename._tag !== "ColumnRenamed") {
    throw new Error("Expected rename");
  }
  assert.deepEqual(rename.fields, ["dataType", "constraints"]);
});

test("changing a table pairing discards only its dependent column answers", () => {
  const table = (name: string, column: string) => ({
    ...model([column]).tables[0]!,
    identity: { name },
    name,
  });
  const source = { tables: [table("old", "value"), table("other", "value")] };
  const target = { tables: [table("first", "label"), table("second", "label")] };
  const fresh = Effect.runSync(prepareMigrationDecisions(source, target));
  const pair = (target: string) => ({ action: "rename" as const, target });
  const answered = {
    ...fresh,
    decisions: fresh.decisions.map((item) => ({
      ...item,
      resolution: onTable(item).table.name === "old" ? pair("first") : { action: "drop" as const },
    })),
  };
  const merge = (document: unknown) => Effect.runSync(mergeMigrationDecisions(fresh, document));
  const expanded = merge(answered);
  assert.equal(expanded.decisions.length, 3);
  const complete = merge({
    ...expanded,
    decisions: expanded.decisions.map((item) =>
      onTable(item).column ? { ...item, resolution: pair("label") } : item,
    ),
  });
  assert.deepEqual(merge(complete), complete);
  const changed = merge({
    ...complete,
    decisions: complete.decisions.map((item) =>
      onTable(item).table.name === "old" && !onTable(item).column
        ? { ...item, resolution: pair("second") }
        : item,
    ),
  });
  assert.equal(changed.decisions[2]!.resolution.action, "pending");
  assert.notEqual(changed.decisions[2]!.id, complete.decisions[2]!.id);
  assert.throws(
    () =>
      merge({
        ...answered,
        decisions: answered.decisions.map((item) => ({
          ...item,
          resolution: pair("first"),
        })),
      }),
    /Multiple source tables/,
  );
});

test("migrate on table and column removals lists the subjects and generates no drop guard", () => {
  const source = {
    tables: [
      ...model(["kept", "gone"]).tables,
      { ...model(["id"]).tables[0]!, identity: { name: "old" }, name: "old" },
    ],
  };
  const target = model(["kept"]);
  const pending = Effect.runSync(prepareMigrationDecisions(source, target));
  const document = {
    ...pending,
    decisions: pending.decisions.map((item) => ({ ...item, resolution: { action: "migrate" } })),
  };
  const resolved = Effect.runSync(resolveMigrationDecisions(source, target, document));
  assert.deepEqual(resolved.decisions, document);
  assert.equal(resolved.diff.dropGuards, undefined);
  assert.deepEqual(resolved.diff.migrations, [
    { table: { name: "old" } },
    { column: "gone", table: { catalog: "main", name: "t" } },
  ]);
  assert.deepEqual(planDatabaseMigration(resolved.diff).migrations, resolved.diff.migrations);
  assert.deepEqual(Effect.runSync(mergeMigrationDecisions(pending, document)), document);
  assert.throws(
    () =>
      Effect.runSync(
        resolveMigrationDecisions(source, target, {
          ...pending,
          decisions: pending.decisions.map((item) => ({
            ...item,
            resolution: { action: "migrate", extra: true },
          })),
        }),
      ),
    /Invalid resolution/,
  );
});

const enumSchema = (name: string, values: string[]): DatabaseSchema => ({
  enums: [{ identity: { name }, name, values }],
  tables: [],
});

test("enum type questions refuse migrate", () => {
  const source = enumSchema("old", ["a"]);
  const target = enumSchema("new", ["a"]);
  const pending = Effect.runSync(prepareMigrationDecisions(source, target));
  assert.equal(pending.decisions.length, 1);
  const document = {
    ...pending,
    decisions: [{ ...pending.decisions[0], resolution: { action: "migrate" } }],
  };
  assert.throws(
    () => Effect.runSync(resolveMigrationDecisions(source, target, document)),
    /Invalid resolution/,
  );
});

test("migrate on a removed enum label lists the label as a subject", () => {
  const source = enumSchema("e", ["a", "b"]);
  // With and without an added label to rename to.
  for (const [target, question] of [
    [enumSchema("e", ["a", "c"]), "Rename value 'b' of e to an added value?"],
    [enumSchema("e", ["a"]), "Remove value 'b' of e?"],
  ] as const) {
    const pending = Effect.runSync(prepareMigrationDecisions(source, target));
    assert.deepEqual(
      pending.decisions.map((item) => item.question),
      [question],
    );
    const document = {
      ...pending,
      decisions: [{ ...pending.decisions[0]!, resolution: { action: "migrate" as const } }],
    };
    const resolved = Effect.runSync(resolveMigrationDecisions(source, target, document));
    // The resolved document is what the decisions line records.
    assert.deepEqual(resolved.decisions, document);
    assert.deepEqual(resolved.diff.migrations, [{ enum: { name: "e" }, value: "b" }]);
    assert.deepEqual(planDatabaseMigration(resolved.diff).migrations, resolved.diff.migrations);
    assert.deepEqual(Effect.runSync(mergeMigrationDecisions(pending, document)), document);
  }
});

test("drop-column questions name the generated columns that read the column", () => {
  const source = model(["a", "b", "x", "y"]);
  const target = model(["x", "y"]);
  const ask = (generated?: Parameters<typeof prepareMigrationDecisions>[3]) =>
    Effect.runSync(prepareMigrationDecisions(source, target, undefined, generated));
  const plain = ask();
  const key = '["main",null,"t"]';
  const hinted = ask(
    new Map([
      [
        key,
        new Map([
          ["y", ["a"]],
          ["x", ["a"]],
        ]),
      ],
    ]),
  );
  const [first, second] = plain.decisions.map((item) => item.question);
  assert.equal(first, `Drop column "a" in ${key}?`);
  assert.deepEqual(
    hinted.decisions.map((item) => item.question),
    [`${first} Generated columns "x", "y" read it.`, second],
  );
  assert.deepEqual(
    hinted.decisions.map(({ question: _, ...item }) => item),
    plain.decisions.map(({ question: _, ...item }) => item),
  );
  const single = new Map([[key, new Map([["x", ["b"]]])]]);
  assert.deepEqual(
    ask(single).decisions.map((item) => item.question),
    [first, `${second} Generated column "x" reads it.`],
  );
  assert.deepEqual(
    Effect.runSync(mergeMigrationDecisions(ask(single), plain, undefined, single)).decisions,
    ask(single).decisions,
  );
});
const inSchema = (schema: string, name: string): DatabaseSchema["tables"][number] => ({
  columns: [{ constraints: [], dataType: "TEXT", key: "a", name: "a" }],
  constraints: [],
  identity: { name, schema },
  name,
  options: {},
});
test("a removed table offers added tables of other schemas, written schema.name", () => {
  const from: DatabaseSchema = { tables: [inSchema("a", "t")] };
  const to: DatabaseSchema = { tables: [inSchema("b", "t"), inSchema("a", "u")] };
  const pending = Effect.runSync(prepareMigrationDecisions(from, to));
  assert.deepEqual(pending.decisions[0]!.candidates, ["b.t", "u"]);
  for (const [target, schema, name] of [
    ["b.t", "b", "t"],
    ["u", "a", "u"],
  ] as const) {
    const resolved = Effect.runSync(
      resolveMigrationDecisions(from, to, {
        ...pending,
        decisions: pending.decisions.map((item) => ({
          ...item,
          resolution: { action: "rename", target },
        })),
      }),
    );
    const renamed = resolved.diff.changes.find((item) => item._tag === "TableRenamed");
    assert.ok(renamed && renamed._tag === "TableRenamed");
    assert.deepEqual(renamed.before.identity, { name: "t", schema: "a" });
    assert.deepEqual(renamed.after.identity, { name, schema });
  }
});
test("a same-schema table named with a dot resolves to itself", () => {
  const from: DatabaseSchema = { tables: [inSchema("a", "t")] };
  const to: DatabaseSchema = { tables: [inSchema("a", "c.d")] };
  const pending = Effect.runSync(prepareMigrationDecisions(from, to));
  assert.deepEqual(pending.decisions[0]!.candidates, ["c.d"]);
  const resolved = Effect.runSync(
    resolveMigrationDecisions(from, to, {
      ...pending,
      decisions: pending.decisions.map((item) => ({
        ...item,
        resolution: { action: "rename", target: "c.d" },
      })),
    }),
  );
  const renamed = resolved.diff.changes.find((item) => item._tag === "TableRenamed");
  assert.ok(renamed && renamed._tag === "TableRenamed");
  assert.deepEqual(renamed.after.identity, { name: "c.d", schema: "a" });
});
test("a candidate string produced by two added tables is not offered", () => {
  const from: DatabaseSchema = { tables: [inSchema("a", "t")] };
  const to: DatabaseSchema = { tables: [inSchema("a", "b.c"), inSchema("b", "c")] };
  const pending = Effect.runSync(prepareMigrationDecisions(from, to));
  assert.deepEqual(pending.decisions[0]!.candidates, []);
});
