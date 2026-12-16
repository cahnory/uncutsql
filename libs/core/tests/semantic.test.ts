import assert from "node:assert/strict";
import { test } from "node:test";

import { Context, Effect, Equal, Result } from "effect";

import { decodeDatabaseSchema, diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type {
  DatabaseSchema,
  Dialect,
  SemanticColumn,
  SemanticFact,
  SemanticValueDomain,
} from "@uncutsql/core";

const structural: DatabaseSchema = {
  tables: [
    {
      columns: [
        { constraints: [], dataType: "Integer", key: "id", name: "Id" },
        { constraints: [], dataType: "Text", key: "code", name: "Display.Code" },
      ],
      constraints: [{ kind: "PrimaryKey", properties: { columns: ["code", "id"] } }],
      identity: { catalog: "tenant", name: "items", schema: "public" },
      name: "Items",
      options: {},
    },
  ],
  views: [
    {
      columns: ["Display.Code"],
      identity: { catalog: "tenant", name: "summary", schema: "reporting" },
      name: "Summary",
      query: "SELECT code FROM items",
    },
  ],
};

class ResolutionPolicy extends Context.Service<ResolutionPolicy, { readonly enabled: boolean }>()(
  "core/tests/ResolutionPolicy",
) {}
class ResolutionError extends Error {
  readonly _tag = "ResolutionError";
}
class MigrationError extends Error {
  readonly _tag = "MigrationError";
}

const migrationOnly: Dialect<string, number, MigrationError> = {
  encodeMigration: (steps) => Effect.succeed(String(steps)),
  format: Effect.succeed,
  lowerMigration: (migration) => Effect.succeed(migration.procedures.length),
  name: "synthetic",
  parse: Effect.succeed,
  toDatabaseSchema: () => Effect.succeed(structural),
};

const known = <T>(value: T) => ({ status: "known", value }) as const;
const unknown = { status: "unknown" } as const;
const integer: SemanticValueDomain = {
  kind: "integer",
  maximum: "9223372036854775807",
  minimum: "-9223372036854775808",
  precision: { digits: 64, radix: 2 },
};
const missingTarget = { catalog: "tenant", name: "external", schema: "public" };

// This fixture resolves its small model directly from the structural fields.
const dialect: Dialect<string, number, MigrationError, never, ResolutionError, ResolutionPolicy> = {
  ...migrationOnly,
  resolveSemanticSchema: (schema) =>
    Effect.gen(function* () {
      if (!(yield* ResolutionPolicy).enabled) {
        return yield* Effect.fail(new ResolutionError("Enable synthetic semantic resolution"));
      }
      const table = schema.tables[0]!;
      const primary = table.constraints[0]?.properties.columns;
      assert.ok(Array.isArray(primary) && primary.every((key) => typeof key === "string"));
      const columns = table.columns.map((column) => {
        const isIdentity = column.dataType === "Integer";
        return {
          computed: isIdentity ? known(null) : known({ storage: unknown }),
          default: known("none" as const),
          identity: { key: column.key, table: table.identity },
          identityGeneration: known(isIdentity ? "by-default" : "none"),
          insert: {
            allowed: known(isIdentity),
            explicitNull: known(isIdentity ? "generates-value" : "rejected"),
            omission: known("allowed" as const),
          },
          name: column.name,
          readNullable: isIdentity ? known(false) : unknown,
          type: {
            declared: known(isIdentity ? integer : { kind: "text" as const }),
            enforcement: known(isIdentity ? "enforced" : "advisory"),
            possibleValues: known(isIdentity ? [integer] : [{ kind: "text" }, integer]),
          },
          update: {
            allowed: known(isIdentity),
            explicitNull: isIdentity
              ? ({
                  reason: "Depends on the update context",
                  status: "conditional",
                } satisfies SemanticFact<"accepted" | "rejected">)
              : known("rejected" as const),
          },
        } satisfies SemanticColumn;
      });
      const view = schema.views![0]!;
      const code = columns[1]!;
      return {
        diagnostics: [
          {
            code: "synthetic.unresolved-reference",
            message: "Add the External relation to resolve the Display.Code reference.",
            severity: "warning",
            subjects: [
              { identity: code.identity, kind: "column" },
              { identity: missingTarget, kind: "relation" },
            ],
          },
          {
            code: "synthetic.unsupported-view",
            message: "Use the Items table to consume schema facts for Summary.",
            severity: "warning",
            subjects: [{ identity: view.identity, kind: "relation" }],
          },
        ],
        schema: {
          dialect: "synthetic",
          relations: [
            {
              columns,
              foreignKeys: [
                {
                  columns: ["id", "code"],
                  target: { columns: primary, status: "resolved", table: table.identity },
                },
                {
                  columns: ["code"],
                  target: {
                    columnNames: ["External.Code"],
                    name: "External",
                    status: "unresolved",
                    table: missingTarget,
                  },
                },
              ],
              identity: table.identity,
              keys: [{ columns: primary, kind: "primary" }],
              kind: "table",
              name: table.name,
              status: "resolved",
            },
            {
              ...(view.columns ? { columnNames: view.columns } : {}),
              identity: view.identity,
              kind: "view",
              name: view.name,
              status: "unsupported",
            },
          ],
        },
      };
    }),
};

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<A extends true> = A;
type Resolution = ReturnType<NonNullable<typeof dialect.resolveSemanticSchema>>;
type _SemanticError = Assert<Equal<Effect.Error<Resolution>, ResolutionError>>;
type _SemanticServices = Assert<Equal<Effect.Services<Resolution>, ResolutionPolicy>>;
type _MigrationError = Assert<
  Equal<Effect.Error<ReturnType<typeof dialect.parse>>, MigrationError>
>;
type _MigrationServices = Assert<Equal<Effect.Services<ReturnType<typeof dialect.parse>>, never>>;

test("a synthetic dialect resolves JSON-restored schemas with usable facts and warnings", () => {
  const restored = Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(structural))));
  assert.ok(dialect.resolveSemanticSchema);
  const resolution = dialect.resolveSemanticSchema(restored);
  const resolve = (enabled: boolean) =>
    resolution.pipe(Effect.provideService(ResolutionPolicy, { enabled }));
  const { diagnostics, schema } = Effect.runSync(resolve(true));
  const [table, view] = schema.relations;
  assert.equal(table?.status, "resolved");
  assert.equal(table.identity, restored.tables[0]!.identity);
  assert.equal(table.name, "Items");
  const [id, code] = table.columns;
  assert.equal(code?.name, "Display.Code");
  assert.deepEqual(code.identity, { key: "code", table: table.identity });
  assert.deepEqual(code.readNullable, unknown);
  assert.deepEqual(code.computed, known({ storage: unknown }));
  assert.deepEqual(code.insert.allowed, known(false));
  assert.deepEqual(code.insert.omission, known("allowed"));
  assert.deepEqual(code.type.possibleValues, known([{ kind: "text" }, integer]));
  assert.deepEqual(id?.type, {
    declared: known(integer),
    enforcement: known("enforced"),
    possibleValues: known([integer]),
  });
  assert.deepEqual(id.readNullable, known(false));
  assert.deepEqual(id.default, known("none"));
  assert.deepEqual(id.identityGeneration, known("by-default"));
  assert.deepEqual(id.insert.explicitNull, known("generates-value"));
  assert.equal(id.update.explicitNull.status, "conditional");
  assert.deepEqual(table.keys, [{ columns: ["code", "id"], kind: "primary" }]);
  assert.deepEqual(table.foreignKeys, [
    {
      columns: ["id", "code"],
      target: { columns: ["code", "id"], status: "resolved", table: table.identity },
    },
    {
      columns: ["code"],
      target: {
        columnNames: ["External.Code"],
        name: "External",
        status: "unresolved",
        table: missingTarget,
      },
    },
  ]);
  assert.deepEqual(view, {
    columnNames: ["Display.Code"],
    identity: restored.views![0]!.identity,
    kind: "view",
    name: "Summary",
    status: "unsupported",
  });
  assert.deepEqual(
    diagnostics.map(({ code, severity }) => [code, severity]),
    [
      ["synthetic.unresolved-reference", "warning"],
      ["synthetic.unsupported-view", "warning"],
    ],
  );
  assert.deepEqual(diagnostics[0]?.subjects, [
    { identity: code.identity, kind: "column" },
    { identity: missingTarget, kind: "relation" },
  ]);
  assert.equal(JSON.stringify(restored), JSON.stringify(structural));

  const failed = Effect.runSync(Effect.result(resolve(false)));
  assert.ok(Result.isFailure(failed));
  assert.ok(failed.failure instanceof ResolutionError);
});

test("text domains are equal when both lack values or list the same labels in order", () => {
  const text = (values?: readonly string[]): SemanticValueDomain =>
    values === undefined ? { kind: "text" } : { kind: "text", values };
  const listOf = (domain: SemanticValueDomain): SemanticValueDomain => ({
    element: { domain, nullable: false },
    kind: "list",
  });
  for (const wrap of [(domain: SemanticValueDomain) => domain, listOf]) {
    const equal = (left?: readonly string[], right?: readonly string[]) =>
      Equal.equals(wrap(text(left)), wrap(text(right)));
    assert.equal(equal(), true);
    assert.equal(equal([], []), true);
    assert.equal(equal(["a", "b"], ["a", "b"]), true);
    assert.equal(equal(["a", "b"], ["b", "a"]), false);
    assert.equal(equal(["a"], ["A"]), false);
    assert.equal(equal(["a"], ["a", "b"]), false);
    assert.equal(equal([]), false);
    assert.equal(equal(["a"]), false);
  }
  const nested = listOf(listOf(text(["b", "a"])));
  assert.equal(Equal.equals(JSON.parse(JSON.stringify(nested)), nested), true);
});

test("migration-only dialects still compare and plan from structural snapshots", () => {
  const sql = Effect.runSync(
    Effect.gen(function* () {
      assert.equal(migrationOnly.resolveSemanticSchema, undefined);
      const ast = yield* migrationOnly.parse("synthetic schema");
      const desired = yield* migrationOnly.toDatabaseSchema(ast);
      const restored = yield* decodeDatabaseSchema(JSON.parse(JSON.stringify(desired)));
      const unchanged = yield* diffDatabases(desired, restored);
      assert.deepEqual(unchanged.changes, []);
      assert.deepEqual(planDatabaseMigration(unchanged).procedures, []);

      const empty = { tables: [] };
      const original = planDatabaseMigration(yield* diffDatabases(empty, desired));
      const restoredPlan = planDatabaseMigration(yield* diffDatabases(empty, restored));
      assert.deepEqual(restoredPlan, original);
      assert.deepEqual(restoredPlan.procedures.map(({ _tag }) => _tag).sort(), [
        "CreateTable",
        "CreateView",
      ]);
      return yield* migrationOnly.encodeMigration(
        yield* migrationOnly.lowerMigration(restoredPlan, empty, restored),
      );
    }),
  );
  assert.equal(sql, "2");
});
