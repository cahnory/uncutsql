import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type {
  SemanticColumn,
  SemanticDatabaseSchema,
  SemanticHiddenColumn,
  SemanticValueDomain,
} from "@uncutsql/core";
import { decodeTypeScriptApplicationSchema, mapper } from "@uncutsql/typescript";
import type { TypeScriptMapperOptions } from "@uncutsql/typescript";

const known = <T>(value: T) => ({ status: "known", value }) as const;
const identity = { catalog: "main", name: "docs" };

const hidden = (
  key: string,
  domain: SemanticValueDomain,
  nullable: boolean,
): SemanticHiddenColumn => ({
  identity: { key, table: identity },
  name: key,
  readNullable: known(nullable),
  type: {
    declared: known(domain),
    enforcement: known("enforced"),
    possibleValues: known([domain]),
  },
});

const column = (key: string, writable: boolean): SemanticColumn => {
  const write = {
    allowed: known(writable),
    explicitNull: known(writable ? ("accepted" as const) : ("rejected" as const)),
  };
  return {
    ...hidden(key, { kind: "text" }, true),
    computed: known(null),
    default: known("none"),
    identityGeneration: known("none"),
    insert: { ...write, omission: known("allowed") },
    update: write,
  };
};

const relationSchema = (writable: boolean): SemanticDatabaseSchema => ({
  dialect: "sqlite",
  relations: [
    {
      columns: [column("body", writable)],
      foreignKeys: [],
      hiddenColumns: [
        hidden("rowid", { kind: "integer" }, false),
        hidden("docs", { kind: "opaque" }, true),
        hidden("rank", { kind: "real" }, true),
      ],
      identity,
      keys: [{ columns: ["rowid"], kind: "primary" }],
      kind: "virtualTable",
      name: "docs",
      status: "resolved",
    },
  ],
});

const map = (writable: boolean, options: TypeScriptMapperOptions = {}) => {
  const input = Effect.runSync(mapper.decodeInput(relationSchema(writable)));
  const { diagnostics, schema } = Effect.runSync(mapper.map(input, options));
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(Effect.runSync(decodeTypeScriptApplicationSchema(schema)), schema);
  const [relation] = schema.relations;
  assert.ok(relation?.status === "mapped");
  assert.equal(relation.kind, "virtualTable");
  return relation;
};

const string = { kind: "primitive", name: "string" } as const;
const nullable = { kind: "union", members: [string, { kind: "null" }] } as const;

test("a writable virtual table maps as a table, hidden columns apart", () => {
  const relation = map(true);
  assert.deepEqual(
    relation.columns.map(({ insert, propertyName, update }) => [propertyName, insert, update]),
    [
      [
        "body",
        { allowed: true, omission: "allowed", value: nullable },
        { allowed: true, omission: "allowed", value: nullable },
      ],
    ],
  );
  // The opaque column has no representation: it keeps its facts and has no `select`.
  assert.deepEqual(
    relation.hiddenColumns?.map((column) => [column.propertyName, Object.keys(column).sort()]),
    [
      ["rowid", ["database", "identity", "propertyName", "select"]],
      ["docs", ["database", "identity", "propertyName"]],
      ["rank", ["database", "identity", "propertyName", "select"]],
    ],
  );
  assert.deepEqual(relation.hiddenColumns![1]!.database, {
    declared: known({ kind: "opaque" }),
  });
  // A key on a hidden column is kept and brands nothing.
  assert.deepEqual(relation.keys, [{ columns: ["rowid"], kind: "primary" }]);
});

test("an opaque hidden column takes the representation a profile gives", () => {
  const relation = map(true, { types: { byKind: { opaque: { value: "string" } } } });
  assert.deepEqual(
    relation.hiddenColumns?.map(({ propertyName }) => propertyName),
    ["rowid", "docs", "rank"],
  );
  assert.deepEqual(relation.hiddenColumns![1]!.select, nullable);
});

test("a read-only virtual table has no insert and no update", () => {
  const relation = map(false);
  assert.deepEqual(
    relation.columns.map(({ insert, select, update }) => ({ insert, select, update })),
    [{ insert: { allowed: false }, select: nullable, update: { allowed: false } }],
  );
});
