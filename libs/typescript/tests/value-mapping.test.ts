import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type {
  DatabaseSchema,
  Dialect,
  SemanticColumn,
  SemanticDatabaseSchema,
  SemanticValueDomain,
} from "@uncutsql/core";
import {
  decodeTypeScriptMapperOptions,
  mapTypeScriptValues,
  resolveTypeScriptProfile,
  typeScriptApplicationContract,
} from "@uncutsql/typescript";
import type { TypeScriptApplicationSchema } from "@uncutsql/typescript";

const known = <T>(value: T) => ({ status: "known", value }) as const;
const unknown = { status: "unknown" } as const;
const tableIdentity = { catalog: "Tenant", name: "records", schema: "main" };
const integer = {
  kind: "integer",
  maximum: "9223372036854775807",
  minimum: "-9223372036854775808",
} as const;
const text = { kind: "text" } as const;
const binary = { kind: "binary" } as const;
const real = { kind: "real" } as const;
const numberValue = { kind: "primitive", name: "number" } as const;
const bigintValue = { kind: "primitive", name: "bigint" } as const;
const stringValue = { kind: "primitive", name: "string" } as const;
const bytesValue = { kind: "binary", name: "Uint8Array" } as const;
const dateValue = { kind: "date", name: "Date" } as const;
const nullValue = { kind: "null" } as const;
const externalValue = {
  kind: "external",
  reference: { exportName: "WireValue", moduleSpecifier: "./wire.js" },
} as const;

const columnType = (
  declared: SemanticValueDomain | null,
  possible: readonly SemanticValueDomain[] = declared === null ? [] : [declared],
): SemanticColumn["type"] => ({
  declared: known(declared),
  enforcement: known("advisory"),
  possibleValues: known(possible),
});

const column = (key: string, overrides: Partial<SemanticColumn> = {}): SemanticColumn => ({
  computed: known(null),
  default: known("none"),
  identity: { key, table: tableIdentity },
  identityGeneration: known("none"),
  insert: {
    allowed: known(true),
    explicitNull: known("rejected"),
    omission: known("required"),
  },
  name: key.toUpperCase(),
  readNullable: known(false),
  type: columnType(integer),
  update: { allowed: known(true), explicitNull: known("rejected") },
  ...overrides,
});

const schema = (...columns: readonly SemanticColumn[]): SemanticDatabaseSchema => ({
  relations: [
    {
      columns,
      foreignKeys: [],
      identity: tableIdentity,
      keys: [],
      kind: "table",
      name: "Records.List",
      status: "resolved",
    },
    {
      columnNames: ["Total.Price"],
      identity: { ...tableIdentity, name: "summary", schema: "reporting" },
      kind: "view",
      name: "Summary",
      status: "unsupported",
    },
    {
      identity: { ...tableIdentity, name: "missing" },
      kind: "table",
      name: "Missing",
      status: "unresolved",
    },
  ],
});

const map = (input: SemanticDatabaseSchema, options?: unknown) =>
  Effect.gen(function* () {
    const decoded = yield* decodeTypeScriptMapperOptions(options);
    const profile = yield* resolveTypeScriptProfile(input, decoded);
    return yield* mapTypeScriptValues(input, profile);
  });

const columnsOf = ({ relations }: TypeScriptApplicationSchema) => {
  const [table] = relations;
  assert.equal(table?.status, "mapped");
  return table.columns;
};

test("equivalent facts from distinct dialects retain qualified identities and SQL property spelling", () => {
  const value = column("value", { name: "Value.Raw", type: columnType(text) });
  const source = (
    name: string,
    dataType: string,
    possible: readonly SemanticValueDomain[],
    options?: unknown,
  ) => {
    const structural: DatabaseSchema = {
      tables: [
        {
          columns: [{ constraints: [], dataType, key: value.identity.key, name: value.name }],
          constraints: [],
          identity: tableIdentity,
          name: "Records.List",
          options: {},
        },
      ],
    };
    const dialect: Required<Pick<Dialect<never, never>, "name" | "resolveSemanticSchema">> = {
      name,
      resolveSemanticSchema: ({ tables }) => {
        const table = tables[0]!;
        const entry = table.columns[0]!;
        assert.equal(entry.dataType, dataType);
        return Effect.succeed({
          diagnostics: [],
          schema: schema({
            ...value,
            identity: { key: entry.key, table: table.identity },
            name: entry.name,
            type: columnType(text, possible),
          }),
        });
      },
    };
    return dialect
      .resolveSemanticSchema(structural)
      .pipe(Effect.flatMap(({ schema }) => map(schema, options)));
  };

  const mapped = Effect.runSync(source("synthetic-a", "TEXT", [text, binary]));
  assert.deepEqual(mapped, Effect.runSync(source("synthetic-b", "VARCHAR(50)", [binary, text])));
  const conservative = { mode: "conservative" };
  assert.deepEqual(
    Effect.runSync(source("synthetic-a", "TEXT", [text, binary], conservative)),
    Effect.runSync(source("synthetic-b", "VARCHAR(50)", [binary, text], conservative)),
  );
  assert.equal(mapped.contract, typeScriptApplicationContract);
  assert.deepEqual(mapped.namedTypes, []);
  assert.deepEqual(mapped.relations[0], {
    columns: [
      {
        identity: value.identity,
        insert: { allowed: true, omission: "required", value: stringValue },
        propertyName: "Value.Raw",
        select: stringValue,
        update: { allowed: true, omission: "allowed", value: stringValue },
      },
    ],
    identity: tableIdentity,
    kind: "table",
    propertyName: "Records.List",
    status: "mapped",
  });

  assert.deepEqual(mapped.relations.slice(1), schema(value).relations.slice(1));
  assert.deepEqual(
    mapped.diagnostics.map(({ code, severity, subjects }) => [code, severity, subjects]),
    schema(value)
      .relations.slice(1)
      .map(({ identity, status }) => [
        `typescript-${status}-relation`,
        "warning",
        [{ identity, kind: "relation" }],
      ]),
  );
});

test("conventional expectations and conservative domains use runtime representations", () => {
  const input = schema(
    column("integer", { type: columnType(integer, [integer, real, text, binary]) }),
    column("binary", { type: columnType(binary, [binary, text]) }),
    column("untyped", { type: columnType(null, [integer, real, binary]) }),
  );
  const select = (options?: unknown) =>
    columnsOf(Effect.runSync(map(input, options))).map(({ select }) => select);
  assert.deepEqual(select(), [
    numberValue,
    bytesValue,
    { kind: "union", members: [bytesValue, numberValue] },
  ]);
  assert.deepEqual(select({ mode: "conservative" }), [
    { kind: "union", members: [bytesValue, numberValue, stringValue] },
    { kind: "union", members: [bytesValue, stringValue] },
    { kind: "union", members: [bytesValue, numberValue] },
  ]);
  assert.deepEqual(select({ runtime: "bigint", types: { binary: externalValue } }), [
    bigintValue,
    externalValue,
    { kind: "union", members: [externalValue, bigintValue, numberValue] },
  ]);
  assert.deepEqual(
    select({ mode: "conservative", runtime: "bigint", types: { integer: "number" } }),
    [
      { kind: "union", members: [bytesValue, numberValue, stringValue] },
      { kind: "union", members: [bytesValue, stringValue] },
      { kind: "union", members: [bytesValue, numberValue] },
    ],
  );
});

test("conservative unions flatten operation overrides and preserve NULL independently", () => {
  const value = column("value", {
    readNullable: known(true),
    type: columnType(text, [text, binary]),
  });
  const [mapped] = columnsOf(
    Effect.runSync(
      map(schema(value), {
        mode: "conservative",
        types: {
          binary: externalValue,
          byKind: {
            text: {
              insert: "string",
              select: { kind: "union", members: ["string", externalValue] },
              update: "Date",
            },
          },
        },
      }),
    ),
  );
  assert.deepEqual(mapped?.select, {
    kind: "union",
    members: [externalValue, stringValue, nullValue],
  });
  assert.deepEqual(mapped.insert, {
    allowed: true,
    omission: "required",
    value: { kind: "union", members: [externalValue, stringValue] },
  });
  assert.deepEqual(mapped.update, {
    allowed: true,
    omission: "allowed",
    value: { kind: "union", members: [externalValue, dateValue] },
  });
});

test("write permission, omission and explicit NULL are independent of read nullability", () => {
  const required = column("required", {
    insert: { allowed: known(true), explicitNull: known("accepted"), omission: known("required") },
  });
  const identity = column("id", {
    identityGeneration: known("by-default"),
    insert: {
      allowed: known(true),
      explicitNull: known("generates-value"),
      omission: known("allowed"),
    },
  });
  const generated = column("generated", {
    insert: { allowed: known(false), explicitNull: unknown, omission: unknown },
    readNullable: known(true),
    update: { allowed: known(false), explicitNull: unknown },
  });
  const updateOnly = column("update", {
    insert: generated.insert,
    update: { allowed: known(true), explicitNull: known("accepted") },
  });
  const mapped = columnsOf(Effect.runSync(map(schema(required, identity, generated, updateOnly))));
  const nullableNumber = { kind: "union", members: [numberValue, nullValue] };
  assert.deepEqual(
    mapped.map(({ insert, select, update }) => [select, insert, update]),
    [
      [
        numberValue,
        { allowed: true, omission: "required", value: nullableNumber },
        { allowed: true, omission: "allowed", value: numberValue },
      ],
      [
        numberValue,
        { allowed: true, omission: "allowed", value: numberValue },
        { allowed: true, omission: "allowed", value: numberValue },
      ],
      [nullableNumber, { allowed: false }, { allowed: false }],
      [
        numberValue,
        { allowed: false },
        { allowed: true, omission: "allowed", value: nullableNumber },
      ],
    ],
  );
});

test("qualified asymmetric overrides can represent unknown and opaque domains", () => {
  const value = column("value", {
    insert: { allowed: known(true), explicitNull: known("accepted"), omission: known("required") },
    readNullable: known(true),
    type: { declared: known({ kind: "opaque" }), enforcement: unknown, possibleValues: unknown },
  });
  const [mapped] = columnsOf(
    Effect.runSync(
      map(schema(value), {
        columns: [
          {
            selector: value.identity,
            types: { insert: "string", select: externalValue, update: "Date" },
          },
        ],
        mode: "conservative",
      }),
    ),
  );
  assert.deepEqual(mapped?.select, { kind: "union", members: [externalValue, nullValue] });
  assert.deepEqual(mapped.insert, {
    allowed: true,
    omission: "required",
    value: { kind: "union", members: [stringValue, nullValue] },
  });
  assert.deepEqual(mapped.update, { allowed: true, omission: "allowed", value: dateValue });

  const [configured] = columnsOf(
    Effect.runSync(map(schema(value), { types: { byKind: { opaque: { value: externalValue } } } })),
  );
  assert.deepEqual(configured?.select, mapped.select);
});

test("unknown and conditional facts produce actionable diagnostics for each affected operation", () => {
  const conditional = {
    reason: "Depends on the default expression.",
    status: "conditional",
  } as const;
  const value = column("value", {
    insert: { allowed: known(true), explicitNull: conditional, omission: conditional },
    name: "Value.Raw",
    readNullable: unknown,
    update: { allowed: unknown, explicitNull: unknown },
  });
  const error = Effect.runSync(Effect.flip(map(schema(value))));
  assert.equal(error.code, "typescript-value-mapping-failed");
  const diagnostics = error.diagnostics?.filter(({ severity }) => severity === "error");
  assert.equal(diagnostics?.length, 4);
  const expected = [
    /select nullability is unknown/,
    /insert explicit NULL behavior is conditional.*Depends on the default expression/,
    /insert omission is conditional.*Depends on the default expression/,
    /update permission is unknown/,
  ];
  for (const [index, diagnostic] of diagnostics.entries()) {
    assert.equal(diagnostic.code, "typescript-unresolved-fact");
    assert.deepEqual(diagnostic.subjects, [{ identity: value.identity, kind: "column" }]);
    assert.match(diagnostic.message, /"Tenant"\."main"\."Records\.List"\."Value\.Raw"/);
    assert.match(diagnostic.message, expected[index]!);
  }
});

test("unresolved domains and unsupported members fail without dropping values from a union", () => {
  const value = column("value", {
    type: {
      declared: unknown,
      enforcement: unknown,
      possibleValues: known([text, { kind: "decimal" }, { kind: "boolean" }, { kind: "json" }]),
    },
  });
  const errors = (input: SemanticColumn, mode: "conventional" | "conservative") =>
    Effect.runSync(Effect.flip(map(schema(input), { mode }))).diagnostics?.filter(
      ({ severity }) => severity === "error",
    );

  const declared = errors(value, "conventional");
  assert.equal(declared?.length, 3);
  assert.match(declared[0]!.message, /declared type expectation is unknown/);

  const unsupported = errors(value, "conservative");
  assert.equal(unsupported?.length, 3);
  for (const diagnostic of unsupported) {
    assert.equal(diagnostic.code, "typescript-unsupported-domain");
    assert.match(diagnostic.message, /boolean, decimal, json.*override/);
    assert.deepEqual(diagnostic.subjects, [{ identity: value.identity, kind: "column" }]);
  }

  const possible = errors(
    { ...value, type: { ...value.type, possibleValues: unknown } },
    "conservative",
  );
  assert.equal(possible?.length, 3);
  assert.match(possible[0]!.message, /possible non-null domain list is unknown/);
});

test("an exhaustive empty non-null domain can map NULL-only operations", () => {
  const value = column("value", {
    insert: { allowed: known(true), explicitNull: known("accepted"), omission: known("required") },
    readNullable: known(true),
    type: columnType(null),
    update: { allowed: known(true), explicitNull: known("accepted") },
  });
  const [mapped] = columnsOf(Effect.runSync(map(schema(value))));
  assert.deepEqual(mapped?.select, nullValue);
  assert.deepEqual(mapped.insert, { allowed: true, omission: "required", value: nullValue });
  assert.deepEqual(mapped.update, { allowed: true, omission: "allowed", value: nullValue });

  const error = Effect.runSync(Effect.flip(map(schema({ ...value, readNullable: known(false) }))));
  assert.equal(error.diagnostics?.[0]?.code, "typescript-empty-domain");
});
