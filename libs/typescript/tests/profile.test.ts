import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type {
  SemanticColumn,
  SemanticDatabaseSchema,
  SemanticFact,
  SemanticRelation,
  TableIdentity,
} from "@uncutsql/core";
import { decodeTypeScriptMapperOptions, resolveTypeScriptProfile } from "@uncutsql/typescript";

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const account = { key: "id", table: { catalog: "main", name: "accounts" } };
const archivedAccount = { key: "id", table: { ...account.table, schema: "archive" } };
const invoice = { key: "id", table: { catalog: "main", name: "invoices" } };
const computed = { key: "total", table: invoice.table };

const column = (identity: SemanticColumn["identity"], writable = true): SemanticColumn => ({
  computed: known(writable ? null : { storage: known("stored") }),
  default: known("none"),
  identity,
  identityGeneration: known("none"),
  insert: {
    allowed: known(writable),
    explicitNull: known("rejected"),
    omission: known(writable ? "required" : "allowed"),
  },
  name: identity.key.toUpperCase(),
  readNullable: known(false),
  type: {
    declared: known({ kind: "integer" }),
    enforcement: known("enforced"),
    possibleValues: known([{ kind: "integer" }]),
  },
  update: { allowed: known(writable), explicitNull: known("rejected") },
});

const table = (identity: TableIdentity, columns: readonly SemanticColumn[]): SemanticRelation => ({
  columns,
  foreignKeys: [],
  identity,
  keys: [],
  kind: "table",
  name: identity.name.toUpperCase(),
  status: "resolved",
});

const schema: SemanticDatabaseSchema = {
  dialect: "sqlite",
  relations: [
    table(account.table, [column(account)]),
    table(archivedAccount.table, [column(archivedAccount)]),
    table(invoice.table, [column(invoice), column(computed, false)]),
    {
      columnNames: ["ID"],
      identity: { catalog: "main", name: "summary" },
      kind: "view",
      name: "Summary",
      status: "unsupported",
    },
  ],
};
const binaryReference = {
  kind: "external",
  reference: { exportName: "Buffer", moduleSpecifier: "node:buffer" },
} as const;
const importedId = {
  kind: "external",
  reference: { exportName: "default", moduleSpecifier: "./account-id.js" },
} as const;

const load = (value?: unknown) =>
  decodeTypeScriptMapperOptions(value).pipe(
    Effect.flatMap((options) => resolveTypeScriptProfile(schema, options)),
  );

test("built-in defaults apply when no profile is configured", () => {
  const profile = Effect.runSync(load());
  assert.equal(profile.mode, "conventional");
  assert.deepEqual(profile.branding, {
    enabled: true,
    property: { kind: "string", name: "~uncutsql/brand" },
  });
  assert.equal(profile.limits, true);
  assert.equal(Effect.runSync(load({ limits: false })).limits, false);
  assert.equal(profile.columnBranding(account), undefined);
  assert.deepEqual(profile.valueType(account, "select", "integer"), {
    kind: "primitive",
    name: "number",
  });
  assert.deepEqual(profile.valueType(account, "insert", "binary"), {
    kind: "binary",
    name: "Uint8Array",
  });
  assert.equal(profile.valueType(account, "select", "json"), undefined);
  assert.equal(profile.valueType(account, "select"), undefined);
});

test("runtime assumptions precede explicit profile-wide integer, binary and mode settings", () => {
  const runtime = Effect.runSync(load({ runtime: "bigint" }));
  assert.deepEqual(runtime.valueType(account, "update", "integer"), {
    kind: "primitive",
    name: "bigint",
  });
  const explicit = Effect.runSync(
    load({
      mode: "conservative",
      runtime: "bigint",
      types: { binary: binaryReference, integer: "number" },
    }),
  );
  assert.equal(explicit.mode, "conservative");
  assert.deepEqual(explicit.valueType(account, "select", "binary"), binaryReference);
  assert.deepEqual(explicit.valueType(account, "select", "integer"), {
    kind: "primitive",
    name: "number",
  });
});

test("qualified column overrides take precedence only for the selected column and operations", () => {
  const profile = Effect.runSync(
    load({
      columns: [
        {
          selector: { ...account, table: { ...account.table, schema: null } },
          types: { select: importedId, value: "boolean" },
        },
        { selector: invoice, types: { update: "Date" } },
      ],
      runtime: "bigint",
      types: {
        byKind: { integer: { select: "string", update: "bigint" } },
        integer: "number",
      },
    }),
  );
  assert.deepEqual(profile.valueType(account, "select", "integer"), importedId);
  assert.deepEqual(profile.valueType(account, "insert", "integer"), {
    kind: "primitive",
    name: "boolean",
  });
  assert.deepEqual(profile.valueType(account, "update"), { kind: "primitive", name: "boolean" });
  assert.deepEqual(profile.valueType(archivedAccount, "update", "integer"), {
    kind: "primitive",
    name: "bigint",
  });
  assert.deepEqual(profile.valueType(invoice, "select", "integer"), {
    kind: "primitive",
    name: "string",
  });
  assert.deepEqual(profile.valueType(invoice, "insert", "integer"), {
    kind: "primitive",
    name: "number",
  });
  assert.deepEqual(profile.valueType(invoice, "update", "integer"), { kind: "date", name: "Date" });
});

test("semantic-kind settings support structured unions and operation-specific external types", () => {
  const profile = Effect.runSync(
    load({
      types: {
        byKind: {
          text: {
            insert: importedId,
            value: {
              kind: "union",
              members: ["string", { kind: "literal", value: 12n }, importedId],
            },
          },
        },
      },
    }),
  );
  assert.deepEqual(profile.valueType(invoice, "insert", "text"), importedId);
  assert.deepEqual(profile.valueType(invoice, "update", "text"), {
    kind: "union",
    members: [{ kind: "primitive", name: "string" }, { kind: "literal", value: 12n }, importedId],
  });
});

test("profile resolution reports unknown, ambiguous and duplicate normalized selectors", () => {
  const error = Effect.runSync(
    Effect.flip(
      load({
        columns: [
          { selector: account },
          { selector: { key: "ID", table: invoice.table } },
          { selector: { key: "id", table: { name: "summary" } } },
          { selector: invoice },
          { selector: { key: invoice.key, table: { name: invoice.table.name } } },
        ],
      }),
    ),
  );
  assert.equal(error.code, "invalid-options");
  assert.deepEqual(
    error.diagnostics?.map(({ code, subjects }) => [code, subjects]),
    [
      [
        "typescript-ambiguous-column",
        [account, archivedAccount].map((identity) => ({ identity, kind: "column" })),
      ],
      ["typescript-unknown-column", []],
      ["typescript-unknown-column", []],
      ["typescript-duplicate-column", [{ identity: invoice, kind: "column" }]],
    ],
  );
});

test("branding may be disabled globally or overridden by normalized column identity", () => {
  const disabled = Effect.runSync(
    load({ branding: false, columns: [{ branding: false, selector: invoice }] }),
  );
  assert.deepEqual(disabled.branding, {
    enabled: false,
    property: { kind: "string", name: "~uncutsql/brand" },
  });
  assert.equal(disabled.columnBranding(invoice), false);

  const scoped = Effect.runSync(
    load({
      branding: { namespace: "billing" },
      columns: [
        { branding: { key: "account" }, selector: archivedAccount },
        { branding: true, selector: invoice },
        { branding: false, selector: computed },
      ],
    }),
  );
  assert.deepEqual(scoped.branding, {
    enabled: true,
    namespace: "billing",
    property: { kind: "string", name: "~uncutsql/brand" },
  });
  assert.equal(scoped.columnBranding(account), undefined);
  assert.deepEqual(scoped.columnBranding(archivedAccount), { key: "account" });
  assert.equal(scoped.columnBranding(invoice), true);
  assert.equal(scoped.columnBranding(computed), false);
});

test("the brand property is a string key by default, a custom one, or the symbol", () => {
  const property = (branding: unknown) => Effect.runSync(load({ branding })).branding.property;
  assert.deepEqual(property(true), { kind: "string", name: "~uncutsql/brand" });
  assert.deepEqual(property({ propertyName: "__brand" }), { kind: "string", name: "__brand" });
  assert.deepEqual(property({ property: "symbol" }), { kind: "symbol" });
  const refused = (branding: unknown) =>
    Effect.runSync(Effect.flip(load({ branding }))).diagnostics?.map(({ code }) => code);
  // A symbol has no name, and a string key needs one.
  assert.deepEqual(refused({ property: "symbol", propertyName: "__brand" }), [
    "typescript-branding-conflict",
  ]);
  assert.deepEqual(refused({ propertyName: "" }), ["typescript-branding-conflict"]);
});

test("profile resolution rejects contradictory branding and explicit prohibited write overrides", () => {
  const error = Effect.runSync(
    Effect.flip(
      load({
        branding: { enabled: false, namespace: "billing" },
        columns: [
          { branding: { key: "account" }, selector: archivedAccount },
          { branding: true, selector: invoice },
          { selector: computed, types: { insert: "number", select: "number", update: "string" } },
        ],
      }),
    ),
  );
  assert.deepEqual(
    error.diagnostics?.map(({ code, subjects }) => [code, subjects[0]]),
    [
      ["typescript-branding-conflict", undefined],
      ["typescript-branding-conflict", { identity: archivedAccount, kind: "column" }],
      ["typescript-branding-conflict", { identity: invoice, kind: "column" }],
      ["typescript-prohibited-write-override", { identity: computed, kind: "column" }],
      ["typescript-prohibited-write-override", { identity: computed, kind: "column" }],
    ],
  );
});

test("the options decoder rejects unknown settings and unsupported value representations", () => {
  const invalid = [
    [null, /object/],
    [{ mode: "loose" }, /mode/],
    [{ runtime: "driver-auto" }, /runtime/],
    [{ types: { integer: "string" } }, /integer/],
    [{ types: { binary: "Buffer" } }, /binary/],
    [{ types: { byKind: { varchar: { value: "string" } } } }, /varchar/],
    [{ types: { byKind: { text: { value: "null" } } } }, /value/],
    [{ columns: [{ selector: invoice, types: { insert: undefined } }] }, /insert/],
    [{ columns: [{ selector: invoice, types: { select: "Promise<string>" } }] }, /select/],
    [
      { columns: [{ selector: invoice, types: { select: { kind: "literal", value: Infinity } } }] },
      /select/,
    ],
    [
      {
        columns: [{ selector: invoice, types: { select: { kind: "union", members: ["number"] } } }],
      },
      /select/,
    ],
    [{ columns: [{ selector: { key: "id" } }] }, /table/],
    [{ branding: { fallback: true } }, /fallback/],
    [
      {
        columns: [
          {
            selector: invoice,
            types: {
              insert: { ...importedId, reference: { exportName: "  ", moduleSpecifier: "foo" } },
            },
          },
        ],
      },
      /exportName/,
    ],
  ] as const;
  for (const [value, message] of invalid) {
    const error = Effect.runSync(Effect.flip(decodeTypeScriptMapperOptions(value)));
    assert.equal(error.code, "invalid-options");
    assert.match(error.message, message);
  }
});
