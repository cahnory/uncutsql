import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type {
  DatabaseSchema,
  Dialect,
  MapperSubjectDescription,
  SemanticColumn,
  SemanticDatabaseSchema,
  SemanticValueDomain,
} from "@uncutsql/core";
import {
  decodeTypeScriptApplicationSchema,
  decodeTypeScriptMapperOptions,
  mapper,
  mapTypeScriptValues,
  renderValueTypes,
  resolveTypeScriptProfile,
  typeScriptApplicationContract,
} from "@uncutsql/typescript";
import type {
  TypeScriptApplicationSchema,
  TypeScriptLimits,
  TypeScriptMapperOptions,
  TypeScriptValueType,
} from "@uncutsql/typescript";

import { applyTypeScriptBrands } from "../src/brand-mapping.ts";
import { printNode } from "../src/print.ts";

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
  dialect: "sqlite",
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
        database: { declared: value.type.declared },
        identity: value.identity,
        insert: { allowed: true, omission: "required", value: stringValue },
        propertyName: "Value.Raw",
        select: stringValue,
        update: { allowed: true, omission: "allowed", value: stringValue },
      },
    ],
    foreignKeys: [],
    identity: tableIdentity,
    keys: [],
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
  const input = schema(required, identity, generated, updateOnly);
  const mapped = columnsOf(Effect.runSync(map(input, { limits: false })));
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

test("a labelled opaque domain (oid, point, circle) has no mapping and asks for an override", () => {
  const value = column("value", {
    type: columnType({ class: "postgresql:point", kind: "opaque" }),
  });
  const [diagnostic] =
    Effect.runSync(Effect.flip(map(schema(value), { mode: "conservative" }))).diagnostics ?? [];
  assert.equal(diagnostic?.code, "typescript-unsupported-domain");
  assert.match(diagnostic!.message, /opaque.*override/);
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

const graph = (
  specs: readonly { composite?: boolean; key: string; parents?: string[]; pk?: boolean }[],
): SemanticDatabaseSchema => ({
  dialect: "sqlite",
  relations: specs.map(({ composite, key, parents = [], pk }) => {
    const table = { name: key };
    const id = column("id", { identity: { key: "id", table }, readNullable: known(true) });
    const part = column("part", { identity: { key: "part", table } });
    return {
      columns: [id, part],
      foreignKeys: parents.map((parent) => ({
        columns: composite ? ["id", "part"] : ["id"],
        target: {
          columns: composite ? ["id", "part"] : ["id"],
          status: "resolved",
          table: { name: parent },
        },
      })),
      identity: table,
      keys: pk ? [{ columns: composite ? ["id", "part"] : ["id"], kind: "primary" }] : [],
      kind: "table",
      name: key,
      status: "resolved",
    };
  }),
});

/** The mapper's description, or a thrown failure. */
const describe = (...args: Parameters<NonNullable<typeof mapper.describe>>) =>
  Result.getOrThrow(mapper.describe!(...args));

const describeColumn = (
  input: SemanticDatabaseSchema,
  identity: SemanticColumn["identity"],
  options: TypeScriptMapperOptions = {},
) => {
  const { schema } = Effect.runSync(mapper.map(input, options));
  assert.ok(mapper.describe);
  return describe(schema, { column: structuredClone(identity) });
};

const columnDescription = (
  select: string,
  insert: string,
  update: string,
  definitions: string[] = [],
  notes?: string[],
): MapperSubjectDescription => ({
  definitions,
  language: "typescript",
  ...(notes === undefined ? {} : { notes }),
  types: [
    { label: "select", text: select },
    { label: "insert", text: insert },
    { label: "update", text: update },
  ],
});

test("describes plain and computed columns with their write policies", () => {
  const plain = column("amount");
  assert.deepEqual(
    describeColumn(schema(plain), plain.identity),
    columnDescription("number", "number", "number"),
  );

  const computed = column("total", {
    computed: known({ storage: known("stored") }),
    insert: { allowed: known(false), explicitNull: known("rejected"), omission: known("allowed") },
    update: { allowed: known(false), explicitNull: known("rejected") },
  });
  assert.deepEqual(
    describeColumn(schema(computed), computed.identity, { runtime: "bigint" }),
    columnDescription("bigint", "never", "never", [], ["runtime profile bigint"]),
  );
});

test("describes a branded primary key, nullable foreign key and table row", () => {
  const base = graph([
    { key: "account", pk: true },
    { key: "order", parents: ["account"] },
    { key: "unrelated", pk: true },
  ]);
  const input = {
    dialect: base.dialect,
    relations: base.relations.map((table) => ({
      ...table,
      ...(table.status !== "resolved"
        ? {}
        : {
            columns: table.columns.map((column) =>
              column.identity.key !== "id"
                ? column
                : {
                    ...column,
                    insert: {
                      ...column.insert,
                      explicitNull: known(table.name === "order" ? "accepted" : "rejected"),
                      omission: known("allowed"),
                    },
                    name: table.name === "order" ? "Account.ID" : column.name,
                    readNullable: known(table.name === "order"),
                  },
            ),
          }),
    })),
  } satisfies SemanticDatabaseSchema;
  const options = { runtime: "bigint" } as const;
  // Hovers name the brand as a reader would and print no Brand import or `export`.
  const definitions = ['type AccountID = Brand<bigint, "account.id">;'];
  assert.deepEqual(
    describeColumn(input, { key: "id", table: { name: "account" } }, options),
    columnDescription("AccountID", "AccountID | undefined", "AccountID", definitions, [
      "runtime profile bigint",
    ]),
  );
  assert.deepEqual(
    describeColumn(input, { key: "id", table: { name: "order" } }, options),
    columnDescription(
      "AccountID | null",
      "AccountID | null | undefined",
      "AccountID",
      definitions,
      ["runtime profile bigint"],
    ),
  );
  assert.ok(mapper.describe);
  const mapped = Effect.runSync(mapper.map(input, options)).schema;
  assert.deepEqual(describe(mapped, { table: { name: "order" } }), {
    definitions,
    language: "typescript",
    types: [{ label: "row", text: '{ "Account.ID": AccountID | null; "PART": bigint; }' }],
  });
});

test("describes runtime and semantic-kind types with the defining policy", () => {
  const value = column("value");
  assert.deepEqual(
    describeColumn(schema(value), value.identity, { runtime: "bigint" }),
    columnDescription("bigint", "bigint", "bigint", [], ["runtime profile bigint"]),
  );
  assert.deepEqual(
    describeColumn(schema(value), value.identity, {
      types: { byKind: { integer: { value: externalValue } } },
    }),
    columnDescription(
      "WireValue",
      "WireValue",
      "WireValue",
      ['import type { WireValue } from "./wire.js";'],
      ["types.byKind.integer"],
    ),
  );
});

test("describes a qualified column override and orders distinct sources per operation", () => {
  const value = column("value", { type: columnType(integer, [integer, binary, text, real, text]) });
  assert.deepEqual(
    describeColumn(schema(value), value.identity, {
      columns: [{ selector: value.identity, types: { select: "boolean" } }],
      mode: "conservative",
      runtime: "bigint",
      types: { binary: "Uint8Array", byKind: { text: { value: "string" } } },
    }),
    columnDescription(
      "boolean",
      "Uint8Array | bigint | number | string",
      "Uint8Array | bigint | number | string",
      [],
      [
        'select: override "Tenant"."main"."Records.List"."VALUE"',
        "insert: types.byKind.text, types.binary, runtime profile bigint",
        "update: types.byKind.text, types.binary, runtime profile bigint",
      ],
    ),
  );
  assert.deepEqual(
    describeColumn(schema(value), value.identity, {
      types: { byKind: { integer: { select: "string" } }, integer: "number" },
    }),
    columnDescription(
      "string",
      "number",
      "number",
      [],
      ["select: types.byKind.integer", "insert: types.integer", "update: types.integer"],
    ),
  );
});

test("describes unsupported and unresolved relations and skips unknown subjects", () => {
  const input = schema(column("value"));
  const mapped = Effect.runSync(mapper.map(input, {})).schema;
  assert.ok(mapper.describe);
  const unsupported = { ...tableIdentity, name: "summary", schema: "reporting" };
  assert.deepEqual(describe(mapped, { table: unsupported }), {
    language: "typescript",
    notes: [
      'The view "Tenant"."reporting"."Summary" is unsupported and has no mapped TypeScript properties.',
    ],
    types: [],
  });
  const unresolved = { ...tableIdentity, name: "missing" };
  assert.deepEqual(describe({ ...mapped, diagnostics: [] }, { table: unresolved }), {
    language: "typescript",
    notes: ["unresolved table"],
    types: [],
  });
  assert.equal(describe(mapped, { table: { name: "records" } }), undefined);
  assert.equal(describe(mapped, { column: { key: "missing", table: tableIdentity } }), undefined);
});

test("mapper brands transitive shared keys across all permitted operations", () => {
  const input = graph([
    { key: "leaf", parents: ["middle"] },
    { key: "middle", parents: ["root"], pk: true },
    { key: "root", pk: true },
    { composite: true, key: "pair", parents: ["composite"], pk: true },
    { composite: true, key: "composite", pk: true },
  ]);
  const override = {
    branding: { key: "Account" },
    selector: { key: "id", table: { name: "root" } },
  };
  const { schema } = Effect.runSync(
    mapper.map(input, { branding: { namespace: "test" }, columns: [override] }),
  );
  const id = JSON.stringify(["explicit", "test", "Account"]);
  assert.deepEqual(schema.namedTypes, [
    { id, name: "Account", value: { base: numberValue, identity: id, kind: "brand" } },
  ]);
  // The 64-bit key as `number` is limited on writes, around the shared named type.
  const written = {
    kind: "limited",
    limits: { integer: true },
    value: { id, kind: "named" },
  } as const;
  for (const relation of schema.relations.slice(0, 3)) {
    assert.ok(relation.status === "mapped");
    assert.deepEqual(relation.columns[0]?.select, {
      kind: "union",
      members: [{ id, kind: "named" }, nullValue],
    });
    assert.deepEqual(relation.columns[0]?.insert, {
      allowed: true,
      omission: "required",
      value: written,
    });
    assert.deepEqual(relation.columns[0]?.update, {
      allowed: true,
      omission: "allowed",
      value: written,
    });
  }
  const plain = Effect.runSync(mapper.map(input, { branding: false })).schema;
  assert.deepEqual(schema.relations.slice(3), plain.relations.slice(3));
  assert.deepEqual(plain.namedTypes, []);
  const scoped = Effect.runSync(
    mapper.map(input, {
      columns: [{ branding: false, selector: { key: "id", table: { name: "middle" } } }],
    }),
  ).schema;
  assert.deepEqual(scoped.relations.slice(0, 2), plain.relations.slice(0, 2));
  assert.equal(
    scoped.namedTypes[0]?.id,
    JSON.stringify(["column", null, null, null, "root", "id"]),
  );
});

test("mapper diagnoses cycles, conflicting roots and incompatible values", () => {
  const cycle = graph([
    { key: "a", parents: ["b"], pk: true },
    { key: "b", parents: ["a"], pk: true },
  ]);
  const shared = graph([
    { key: "a", pk: true },
    { key: "b", pk: true },
    { key: "c", parents: ["a", "b"] },
  ]);
  const child = graph([
    { key: "a", pk: true },
    { key: "c", parents: ["a"] },
  ]);
  const selector = { key: "id", table: { name: "c" } };
  for (const [input, opts, expected] of [
    [cycle, {}, "typescript-brand-cycle"],
    [shared, {}, "typescript-conflicting-brands"],
    [
      child,
      { columns: [{ selector, types: { select: "string" } }] },
      "typescript-incompatible-brand",
    ],
    [
      child,
      { columns: [{ branding: { key: "different" }, selector }] },
      "typescript-conflicting-brands",
    ],
  ] as const) {
    const error = Effect.runSync(Effect.flip(mapper.map(input, opts)));
    assert.equal(error.code, expected);
    assert.equal(error.diagnostics?.[0]?.subjects[0]?.kind, "column");
  }
  const anchored = Effect.runSync(
    mapper.map(cycle, {
      columns: [{ branding: { key: "same" }, selector: { key: "id", table: { name: "b" } } }],
    }),
  );
  assert.equal(anchored.schema.namedTypes.length, 1);
});

const nested = (domain: SemanticValueDomain, nullable = true) => ({ domain, nullable });
const deepDomain: SemanticValueDomain = {
  element: nested({
    fields: [
      { ...nested(text, false), name: "Label" },
      {
        ...nested({
          key: text,
          kind: "map",
          value: nested({ element: nested(integer), kind: "list", length: 3 }),
        }),
        name: "label",
      },
    ],
    kind: "struct",
  }),
  kind: "list",
};

const commented = (comment: string, columnComment: string): SemanticDatabaseSchema => {
  const [table, ...others] = schema(
    column("id", { comment: columnComment }),
    column("plain"),
  ).relations;
  return { dialect: "sqlite", relations: [{ ...table!, comment }, ...others] };
};

test("table and column comments are copied unless the profile drops them", () => {
  const input = commented("Records", "Key\r\nof */ a record");
  assert.deepEqual(Effect.runSync(mapper.decodeInput(input)), input);
  for (const options of [undefined, { comments: true }, { comments: false }]) {
    const decoded = Effect.runSync(mapper.decodeOptions(options));
    const { schema: mapped } = Effect.runSync(mapper.map(input, decoded));
    const [table] = mapped.relations;
    assert.ok(table?.status === "mapped");
    const kept = options?.comments !== false;
    assert.equal(table.comment, kept ? "Records" : undefined);
    assert.equal("comment" in table, kept);
    assert.deepEqual(
      table.columns.map(({ comment }) => comment),
      [kept ? "Key\r\nof */ a record" : undefined, undefined],
    );
    assert.equal("comment" in table.columns[1]!, false);
  }
});

test("the mapper input decoder refuses an empty relation or column comment", () => {
  for (const input of [commented("", "Key"), commented("Records", "")]) {
    const error = Effect.runSync(Effect.flip(mapper.decodeInput(input)));
    assert.equal(error.code, "invalid-input");
  }
});

test("the mapper input decoder accepts nested list, struct and map domains at depth", () => {
  const input = schema(column("value", { type: columnType(deepDomain, [deepDomain, text]) }));
  assert.deepEqual(Effect.runSync(mapper.decodeInput(input)), input);
});

test("the mapper input decoder refuses invalid nested domains with invalid-input", () => {
  const struct = (fields: readonly unknown[]) =>
    ({ element: nested({ fields, kind: "struct" } as never), kind: "list" }) as const;
  const invalid = [
    struct([]),
    struct([
      { ...nested(text), name: "same" },
      { ...nested(integer), name: "same" },
    ]),
    ...[0, -1, 1.5].map((length) => ({ element: nested(text), kind: "list", length })),
    { key: { element: nested(text), kind: "list", length: 0 }, kind: "map", value: nested(text) },
  ] as const;
  for (const domain of invalid) {
    const input = schema(column("value", { type: columnType(domain as never) }));
    const error = Effect.runSync(Effect.flip(mapper.decodeInput(input)));
    assert.equal(error.code, "invalid-input");
  }
});

test("the mapper input decoder keeps numeric non-finite lists and refuses invalid ones", () => {
  const nonFinite = ["NaN", "Infinity", "-Infinity"] as const;
  for (const list of [[nonFinite[0]], [nonFinite[1], nonFinite[2]], [...nonFinite]]) {
    const input = schema(column("value", { type: columnType({ kind: "real", nonFinite: list }) }));
    assert.deepEqual(Effect.runSync(mapper.decodeInput(input)), input);
  }
  for (const list of [[], ["Infinity", "NaN"], ["NaN", "NaN"], ["-Infinity", "Infinity"], ["x"]]) {
    const input = schema(
      column("value", { type: columnType({ kind: "real", nonFinite: list as never }) }),
    );
    const error = Effect.runSync(Effect.flip(mapper.decodeInput(input)));
    assert.equal(error.code, "invalid-input");
  }
});

const array = (element: TypeScriptValueType) => ({ element, kind: "array" }) as const;
const object = (...entries: [string, TypeScriptValueType][]) =>
  ({ kind: "object", properties: entries.map(([name, value]) => ({ name, value })) }) as const;
const orNull = (value: TypeScriptValueType) =>
  ({ kind: "union", members: [value, nullValue] }) as TypeScriptValueType;
const entries = (key: TypeScriptValueType, value: TypeScriptValueType) =>
  array(object(["key", key], ["value", value]));
const listOf = (domain: SemanticValueDomain, nullable = true, length?: number) =>
  ({
    element: nested(domain, nullable),
    kind: "list",
    ...(length === undefined ? {} : { length }),
  }) as const satisfies SemanticValueDomain;
const structOf = (...fields: [string, SemanticValueDomain, boolean][]): SemanticValueDomain => ({
  fields: fields.map(([name, domain, nullable]) => ({ ...nested(domain, nullable), name })),
  kind: "struct",
});
const mapOf = (key: SemanticValueDomain, value: SemanticValueDomain, nullable = true) =>
  ({ key, kind: "map", value: nested(value, nullable) }) as const satisfies SemanticValueDomain;
const selectOf = (domain: SemanticValueDomain, options?: unknown, possible = [domain]) =>
  columnsOf(
    Effect.runSync(map(schema(column("value", { type: columnType(domain, possible) })), options)),
  )[0]!;
const errorsOf = (domain: SemanticValueDomain, options?: unknown) =>
  Effect.runSync(
    Effect.flip(map(schema(column("value", { type: columnType(domain) })), options)),
  ).diagnostics?.filter(({ severity }) => severity === "error") ?? [];

test("list, fixed-length list, struct and map domains map to arrays and objects at depth", () => {
  assert.deepEqual(selectOf(listOf(text)).select, array(orNull(stringValue)));
  assert.deepEqual(selectOf(listOf(text, false, 3)).select, array(stringValue));
  assert.deepEqual(selectOf(listOf(listOf(real, false), false)).select, array(array(numberValue)));
  assert.deepEqual(
    selectOf(structOf(["b", text, false], ["a", real, true])).select,
    object(["b", stringValue], ["a", orNull(numberValue)]),
  );
  assert.deepEqual(
    selectOf(mapOf(text, integer)).select,
    entries(stringValue, orNull(numberValue)),
  );
  assert.deepEqual(
    selectOf(deepDomain).select,
    array(
      orNull(
        object(
          ["Label", stringValue],
          ["label", orNull(entries(stringValue, orNull(array(orNull(numberValue)))))],
        ),
      ),
    ),
  );
  // Each domain of a kind is mapped, then results are deduplicated structurally.
  const conservative = selectOf(listOf(text), { mode: "conservative" }, [
    listOf(text),
    real,
    listOf(real),
    listOf(text, true, 2),
  ]);
  assert.deepEqual(conservative.select, {
    kind: "union",
    members: [array(orNull(stringValue)), array(orNull(numberValue)), numberValue],
  });
});

test("per-operation byKind settings apply inside composites", () => {
  const value = selectOf(mapOf(listOf(text, false), structOf(["at", { kind: "date" }, true])), {
    types: { byKind: { date: { insert: "string", value: "Date" }, text: { update: "bigint" } } },
  });
  const expected = (key: TypeScriptValueType, at: TypeScriptValueType) =>
    entries(array(key), orNull(object(["at", orNull(at)])));
  assert.deepEqual(value.select, expected(stringValue, dateValue));
  assert.deepEqual(value.insert, {
    allowed: true,
    omission: "required",
    value: expected(stringValue, stringValue),
  });
  assert.deepEqual(value.update, {
    allowed: true,
    omission: "allowed",
    value: expected(bigintValue, dateValue),
  });
});

test("a composite byKind entry or a column override replaces the whole value", () => {
  const unsupportedInside = listOf(structOf(["at", { kind: "date" }, false]));
  const configured = selectOf(unsupportedInside, {
    types: { byKind: { list: { select: externalValue }, struct: { value: "string" } } },
  });
  assert.deepEqual(configured.select, externalValue);
  assert.deepEqual(configured.update, {
    allowed: true,
    omission: "allowed",
    value: array(orNull(stringValue)),
  });
  const overridden = selectOf(unsupportedInside, {
    columns: [
      { selector: { key: "value", table: tableIdentity }, types: { value: externalValue } },
    ],
    types: { byKind: { list: { value: "string" } } },
  });
  for (const value of [
    overridden.select,
    overridden.insert.allowed && overridden.insert.value,
    overridden.update.allowed && overridden.update.value,
  ]) {
    assert.deepEqual(value, externalValue);
  }
});

const allowed = (...values: string[]): SemanticValueDomain => ({ kind: "text", values });
const literal = (value: string) => ({ kind: "literal", value }) as const;
const union = (...members: TypeScriptValueType[]) =>
  ({ kind: "union", members }) as unknown as TypeScriptValueType;

test("the mapper input decoder keeps text values, nested too, and refuses repeated ones", () => {
  const domains = [text, allowed(), allowed("b", "a"), listOf(listOf(allowed("b", "a")))];
  const input = schema(column("value", { type: columnType(domains[2]!, domains) }));
  assert.deepEqual(Effect.runSync(mapper.decodeInput(input)), input);
  for (const domain of [allowed("a", "a"), listOf(allowed("a", "a"))]) {
    const invalid = schema(column("value", { type: columnType(domain) }));
    assert.equal(Effect.runSync(Effect.flip(mapper.decodeInput(invalid))).code, "invalid-input");
  }
});

test("allowed values map to a literal union in the type's order, deduplicated", () => {
  assert.deepEqual(selectOf(allowed("pro", "free")).select, union(literal("pro"), literal("free")));
  assert.deepEqual(selectOf(allowed("only")).select, literal("only"));
  assert.deepEqual(
    selectOf(allowed("b", "a"), { mode: "conservative" }, [
      allowed("b", "a"),
      real,
      allowed("c", "a"),
    ]).select,
    union(numberValue, literal("b"), literal("a"), literal("c")),
  );
  assert.deepEqual(
    selectOf(listOf(allowed("b", "a"))).select,
    array(union(literal("b"), literal("a"), nullValue)),
  );
  assert.deepEqual(
    selectOf(mapOf(allowed("k"), listOf(allowed("v"), false), false)).select,
    entries(literal("k"), array(literal("v"))),
  );
});

test("an empty value set maps to NULL when nullable and is otherwise an empty domain", () => {
  const nullable = column("value", { readNullable: known(true), type: columnType(allowed()) });
  const error = Effect.runSync(Effect.flip(map(schema(nullable))));
  assert.deepEqual(
    error.diagnostics?.filter(({ severity }) => severity === "error").map(({ code }) => code),
    ["typescript-empty-domain", "typescript-empty-domain"],
  );
  assert.deepEqual(selectOf(listOf(allowed())).select, array(nullValue));
  for (const domain of [
    allowed(),
    listOf(allowed(), false),
    structOf(["a", allowed(), false]),
    mapOf(allowed(), real),
  ]) {
    const diagnostics = errorsOf(domain);
    assert.ok(diagnostics.length > 0);
    assert.deepEqual(
      [...new Set(diagnostics.map(({ code }) => code))],
      ["typescript-empty-domain"],
    );
  }
  assert.match(errorsOf(listOf(allowed(), false))[0]!.message, /no representable values at \[\]/);
});

test("a column override comes before allowed values, which come before byKind.text", () => {
  const byKind = { text: { value: externalValue } };
  const literals = union(literal("pro"), literal("free"));
  assert.deepEqual(selectOf(allowed("pro", "free"), { types: { byKind } }).select, literals);
  assert.deepEqual(selectOf(text, { types: { byKind } }).select, externalValue);
  const overridden = selectOf(allowed("pro", "free"), {
    columns: [{ selector: { key: "value", table: tableIdentity }, types: { select: "number" } }],
    types: { byKind },
  });
  assert.deepEqual(overridden.select, numberValue);
  assert.deepEqual(overridden.update, { allowed: true, omission: "allowed", value: literals });
});

test('types.allowedValues "kind" ignores values, nested too', () => {
  const options = { types: { allowedValues: "kind" } };
  assert.deepEqual(selectOf(allowed("a"), options).select, stringValue);
  assert.deepEqual(selectOf(allowed(), options).select, stringValue);
  assert.deepEqual(selectOf(listOf(allowed("a"), false), options).select, array(stringValue));
  const byKind = { text: { value: externalValue } };
  assert.deepEqual(
    selectOf(allowed("a"), { types: { allowedValues: "kind", byKind } }).select,
    externalValue,
  );
  assert.deepEqual(
    selectOf(allowed("a"), { types: { allowedValues: "literals" } }).select,
    literal("a"),
  );
  const invalid = Effect.runSync(
    Effect.flip(decodeTypeScriptMapperOptions({ types: { allowedValues: "string" } })),
  );
  assert.equal(invalid.code, "invalid-options");
});

test("unsupported nested kinds report their paths", () => {
  const domain = structOf(
    ["address", structOf(["since", { kind: "date" }, true]), true],
    ["tags", listOf({ kind: "json" }), false],
    ["a b", mapOf({ kind: "boolean" }, listOf({ kind: "date" })), true],
    ["dup", listOf(structOf(["since", { kind: "date" }, true])), true],
  );
  const diagnostics = errorsOf(listOf(domain));
  assert.equal(diagnostics.length, 3);
  assert.deepEqual(
    diagnostics.map(({ code }) => code),
    Array(3).fill("typescript-unsupported-domain"),
  );
  assert.equal(
    diagnostics[0]!.message,
    'Column "Tenant"."main"."Records.List"."VALUE": No TypeScript representation for the select domains date at [].address.since, json at [].tags[], boolean at []."a b"{key}, date at []."a b"{value}[], date at [].dup[].since. Configure a semantic-kind or qualified column type override for this operation.',
  );
  assert.match(diagnostics[1]!.message, /the insert domains date at \[\]\.address\.since,/);
  assert.match(
    errorsOf(mapOf(text, { kind: "json" }, false))[0]!.message,
    /domains json at \{value\}\. /,
  );
});

test("top-level unsupported kinds keep their message", () => {
  const value = column("value", {
    type: columnType(null, [{ kind: "json" }, listOf({ kind: "date" }), { kind: "boolean" }]),
  });
  const [diagnostic] = Effect.runSync(Effect.flip(map(schema(value)))).diagnostics ?? [];
  assert.equal(
    diagnostic?.message,
    'Column "Tenant"."main"."Records.List"."VALUE": No TypeScript representation for the select domains boolean, json, date at []. Configure a semantic-kind or qualified column type override for this operation.',
  );
  const flat = column("value", {
    type: columnType(null, [{ kind: "json" }, text, { kind: "boolean" }, { kind: "json" }]),
  });
  const [flatDiagnostic] = Effect.runSync(Effect.flip(map(schema(flat)))).diagnostics ?? [];
  assert.equal(
    flatDiagnostic?.message,
    'Column "Tenant"."main"."Records.List"."VALUE": No TypeScript representation for the select domains boolean, json. Configure a semantic-kind or qualified column type override for this operation.',
  );
});

const limited = (
  maximum: string,
  value: typeof numberValue | { readonly id: string; readonly kind: "named" } = numberValue,
) => ({ kind: "limited", limits: { integer: true, maximum }, value }) as const;

/** Brand a `root` key and the `child` foreign key to it, with the given `id` write values. */
const brandWrites = (
  writes: Record<string, { insert: TypeScriptValueType; update: TypeScriptValueType }>,
) => {
  const input = graph([
    { key: "root", pk: true },
    { key: "child", parents: ["root"] },
  ]);
  const profile = Effect.runSync(
    resolveTypeScriptProfile(input, Effect.runSync(decodeTypeScriptMapperOptions(undefined))),
  );
  const values = Effect.runSync(mapTypeScriptValues(input, profile));
  const relations = values.relations.map((relation) => {
    assert.ok(relation.status === "mapped");
    const { insert, update } = writes[relation.identity.name]!;
    return {
      ...relation,
      columns: relation.columns.map((c) => {
        assert.ok(c.insert.allowed && c.update.allowed);
        return c.identity.key === "id"
          ? {
              ...c,
              insert: { ...c.insert, value: insert },
              update: { ...c.update, value: update },
            }
          : c;
      }),
    };
  });
  const branded = Effect.runSync(applyTypeScriptBrands(input, { ...values, relations }, profile));
  const ids = branded.relations.map((relation) => {
    assert.ok(relation.status === "mapped");
    const { insert, select, update } = relation.columns[0]!;
    assert.ok(insert.allowed && update.allowed);
    return { insert: insert.value, select, update: update.value };
  });
  return { ids, schema: branded };
};

const rootId = JSON.stringify(["column", null, null, null, "root", "id"]);
const rootRef = { id: rootId, kind: "named" } as const;

test("brands wrap in each write's own limits and share one named type", () => {
  const { ids, schema } = brandWrites({
    child: {
      insert: limited("9"),
      update: { kind: "union", members: [limited("99"), nullValue] },
    },
    root: { insert: limited("2147483647"), update: numberValue },
  });
  assert.deepEqual(schema.namedTypes, [
    { id: rootId, name: "rootID", value: { base: numberValue, identity: rootId, kind: "brand" } },
  ]);
  const select = { kind: "union", members: [rootRef, nullValue] };
  assert.deepEqual(ids, [
    { insert: limited("2147483647", rootRef), select, update: rootRef },
    {
      insert: limited("9", rootRef),
      select,
      update: { kind: "union", members: [limited("99", rootRef), nullValue] },
    },
  ]);
});

test("a branded union of several representations drops its limits", () => {
  const mixed: TypeScriptValueType = {
    kind: "union",
    members: [limited("9"), stringValue, nullValue],
  };
  const writes = { insert: mixed, update: mixed };
  const { ids } = brandWrites({ child: writes, root: writes });
  assert.deepEqual(ids[0]?.insert, {
    kind: "union",
    members: [
      {
        base: { kind: "union", members: [numberValue, stringValue] },
        identity: rootId,
        kind: "brand",
      },
      nullValue,
    ],
  });
});

test("branded limits leave the rendered types unchanged", () => {
  const render = (insert: TypeScriptValueType, update: TypeScriptValueType) => {
    const writes = { insert, update };
    const { ids, schema } = brandWrites({ child: writes, root: writes });
    const rendered = Result.getOrThrow(
      renderValueTypes(
        schema.namedTypes,
        ids.flatMap((id) => [id.select, id.insert, id.update]),
        schema.brand,
      ),
    );
    return [rendered.imports, rendered.namedTypes, rendered.values].map((nodes) =>
      nodes.map(printNode),
    );
  };
  assert.deepEqual(
    render(limited("9"), { kind: "union", members: [limited("99"), nullValue] }),
    render(numberValue, { kind: "union", members: [numberValue, nullValue] }),
  );
});

const allNonFinite = ["NaN", "Infinity", "-Infinity"] as const;
const infinities = ["Infinity", "-Infinity"] as const;
const numberWith = (nonFinite: readonly ("NaN" | "Infinity" | "-Infinity")[]) =>
  ({ ...numberValue, nonFinite }) as const;
const integerOf = (maximum: string): SemanticValueDomain => ({
  kind: "integer",
  maximum,
  minimum: `-${maximum}`,
});

/** The select, insert and update values of one column. */
const operationsOf = (type: SemanticColumn["type"], options?: unknown) => {
  const [mapped] = columnsOf(Effect.runSync(map(schema(column("value", { type })), options)));
  assert.ok(mapped?.insert.allowed && mapped.update.allowed);
  return [mapped.select, mapped.insert.value, mapped.update.value];
};
const everywhere = (value: TypeScriptValueType) => [value, value, value];

test("PostgreSQL numbers carry the nonFinite of their domain in every operation", () => {
  const asNumber = {
    types: { byKind: { decimal: { value: "number" }, integer: { value: "number" } } },
  };
  const doublePrecision: SemanticValueDomain = { kind: "real", nonFinite: allNonFinite };
  const bare: SemanticValueDomain = { kind: "decimal", nonFinite: allNonFinite };
  const money: SemanticValueDomain = {
    kind: "decimal",
    nonFinite: ["NaN"],
    precision: { digits: 12, radix: 10, scale: 2 },
  };
  for (const [domain, options, expected] of [
    [doublePrecision, undefined, numberWith(allNonFinite)],
    [bare, asNumber, numberWith(allNonFinite)],
    [money, asNumber, numberWith(["NaN"])],
    [money, { types: { byKind: { decimal: { value: "string" } } } }, stringValue],
    [integerOf("32767"), asNumber, numberValue],
    [integerOf("2147483647"), asNumber, numberValue],
    [integer, asNumber, numberValue],
    [integer, { runtime: "bigint" }, bigintValue],
    [doublePrecision, { types: { byKind: { real: { value: "bigint" } } } }, bigintValue],
  ] as const) {
    const shapes = operationsOf(columnType(domain), { ...options, limits: false });
    assert.deepEqual(shapes, everywhere(expected));
  }
});

test("SQLite numbers carry ±Infinity and domains mapping to one number merge", () => {
  const sqliteReal: SemanticValueDomain = { kind: "real", nonFinite: infinities };
  const asNumber = { limits: false, types: { integer: "number" } };
  assert.deepEqual(
    operationsOf(columnType(sqliteReal), asNumber),
    everywhere(numberWith(infinities)),
  );
  assert.deepEqual(operationsOf(columnType(integer), asNumber), everywhere(numberValue));
  const conservative = { mode: "conservative", ...asNumber };
  const affinity = columnType(integer, [integer, sqliteReal]);
  assert.deepEqual(operationsOf(affinity, conservative), everywhere(numberWith(infinities)));
  // The union is ordered whatever the order of the domains, nested values included.
  const mixed = columnType(null, [{ kind: "decimal", nonFinite: ["NaN"] }, sqliteReal]);
  assert.deepEqual(
    operationsOf(mixed, {
      ...conservative,
      types: { byKind: { decimal: { value: "number" } } },
    }),
    everywhere(numberWith(allNonFinite)),
  );
  const lists = columnType(null, [listOf(integer, false), listOf(sqliteReal, false)]);
  assert.deepEqual(operationsOf(lists, conservative), everywhere(array(numberWith(infinities))));
});

test("a column override gets no nonFinite", () => {
  const selector = { key: "value", table: { name: "records" } };
  const domain: SemanticValueDomain = { kind: "real", nonFinite: allNonFinite };
  assert.deepEqual(
    operationsOf(columnType(domain), { columns: [{ selector, types: { value: "number" } }] }),
    everywhere(numberValue),
  );
});

/** A `root` primary key of one domain, referenced by a `child` column of another. */
const references = (key: SemanticValueDomain, reference: SemanticValueDomain) => {
  const input = graph([
    { key: "root", pk: true },
    { key: "child", parents: ["root"] },
  ]);
  return {
    dialect: input.dialect,
    relations: input.relations.map((relation) => {
      assert.ok(relation.status === "resolved");
      const domain = relation.name === "root" ? key : reference;
      return {
        ...relation,
        columns: relation.columns.map((c) => ({
          ...c,
          readNullable: known(false),
          type: columnType(domain),
        })),
      };
    }),
  };
};

test("a column whose nonFinite differs from the named brand gets an exact inline brand", () => {
  const sqliteReal: SemanticValueDomain = { kind: "real", nonFinite: infinities };
  const decimal = (nonFinite: readonly ("NaN" | "Infinity" | "-Infinity")[]) =>
    ({ kind: "decimal", nonFinite }) as const;
  for (const [key, reference, options, keyBase, referenceBase] of [
    [integer, sqliteReal, { types: { integer: "number" } }, numberValue, numberWith(infinities)],
    [
      decimal(["NaN"]),
      decimal(allNonFinite),
      { types: { byKind: { decimal: { value: "number" } } } },
      numberWith(["NaN"]),
      numberWith(allNonFinite),
    ],
  ] as const) {
    const input = references(key, reference);
    const { schema: mapped } = Effect.runSync(mapper.map(input, { ...options, limits: false }));
    assert.deepEqual(mapped.namedTypes, [
      { id: rootId, name: "rootID", value: { base: keyBase, identity: rootId, kind: "brand" } },
    ]);
    const values = mapped.relations.map((relation) => {
      assert.ok(relation.status === "mapped");
      const { insert, select, update } = relation.columns[0]!;
      assert.ok(insert.allowed && update.allowed);
      return [select, insert.value, update.value];
    });
    const inline = { base: referenceBase, identity: rootId, kind: "brand" } as const;
    assert.deepEqual(values, [everywhere(rootRef), everywhere(inline)]);

    // The type renderer and hovers show the one named type.
    const rendered = Result.getOrThrow(
      renderValueTypes(mapped.namedTypes, values.flat(), mapped.brand),
    );
    assert.deepEqual(
      rendered.values.map(printNode),
      Array.from({ length: 6 }, () => "RootID"),
    );
    const hover = (table: string) => {
      const description = describe(mapped, { column: { key: "id", table: { name: table } } });
      return [description?.definitions, description?.types];
    };
    assert.deepEqual(hover("child"), hover("root"));
  }
});

const within = (limits: TypeScriptLimits, value: TypeScriptValueType = numberValue) =>
  ({ kind: "limited", limits, value }) as TypeScriptValueType;
/** A select value without limits, and one write value for both insert and update. */
const readAndWrite = (select: TypeScriptValueType, write: TypeScriptValueType) => [
  select,
  write,
  write,
];

// The domains the PostgreSQL and SQLite semantic column types produce.
const pgInteger = (digits: number, maximum: string): SemanticValueDomain => ({
  kind: "integer",
  maximum,
  minimum: `-${BigInt(maximum) + 1n}`,
  precision: { digits, radix: 2 },
});
const pgSmallint = pgInteger(16, "32767");
const pgInt = pgInteger(32, "2147483647");
const pgBigint = pgInteger(64, "9223372036854775807");
const pgNumeric = (digits: number, scale: number): SemanticValueDomain => ({
  kind: "decimal",
  nonFinite: ["NaN"],
  precision: { digits, radix: 10, scale },
});
const varchar: SemanticValueDomain = { kind: "text", maxLength: 10 };
const uuid: SemanticValueDomain = { class: "postgresql:uuid", kind: "text", maxLength: 36 };
const enumeration: SemanticValueDomain = { kind: "text", values: ["draft", "sent"] };
const draftOrSent: TypeScriptValueType = {
  kind: "union",
  members: [
    { kind: "literal", value: "draft" },
    { kind: "literal", value: "sent" },
  ],
};
const decimalAs = (name: "number" | "string") => ({
  types: { byKind: { decimal: { value: name } } },
});
const integerAsString = { types: { byKind: { integer: { value: "string" } } } };

test("writes carry the limits of PostgreSQL types, and reads none", () => {
  const bounded = (minimum: string, maximum: string) => within({ integer: true, maximum, minimum });
  const bigintBounded = (minimum: string, maximum: string) =>
    within({ maximum, minimum }, bigintValue);
  const digits = (digits: number, scale: number, value: TypeScriptValueType) =>
    within({ decimal: { digits, scale } }, value);
  const allValues = numberWith(allNonFinite);
  for (const [domain, options, select, write] of [
    [pgSmallint, undefined, numberValue, bounded("-32768", "32767")],
    [pgInt, undefined, numberValue, bounded("-2147483648", "2147483647")],
    // 64-bit bounds are not safe integers: only the safe-integer check remains.
    [pgBigint, undefined, numberValue, within({ integer: true })],
    [pgSmallint, { runtime: "bigint" }, bigintValue, bigintBounded("-32768", "32767")],
    [pgInt, { runtime: "bigint" }, bigintValue, bigintBounded("-2147483648", "2147483647")],
    [
      pgBigint,
      { runtime: "bigint" },
      bigintValue,
      bigintBounded("-9223372036854775808", "9223372036854775807"),
    ],
    [pgSmallint, integerAsString, stringValue, digits(5, 0, stringValue)],
    [pgBigint, integerAsString, stringValue, digits(19, 0, stringValue)],
    [{ kind: "integer", maximum: "9" }, integerAsString, stringValue, stringValue],
    [
      pgNumeric(12, 2),
      decimalAs("number"),
      numberWith(["NaN"]),
      digits(12, 2, numberWith(["NaN"])),
    ],
    [pgNumeric(12, 2), decimalAs("string"), stringValue, digits(12, 2, stringValue)],
    [pgNumeric(2, 5), decimalAs("string"), stringValue, digits(2, 5, stringValue)],
    // The contract has no negative scale.
    [pgNumeric(2, -3), decimalAs("string"), stringValue, stringValue],
    [{ kind: "decimal", nonFinite: allNonFinite }, decimalAs("number"), allValues, allValues],
    [
      { kind: "real", nonFinite: allNonFinite, precision: { digits: 24, radix: 2 } },
      undefined,
      allValues,
      allValues,
    ],
    [
      { kind: "real", nonFinite: allNonFinite, precision: { digits: 53, radix: 2 } },
      undefined,
      allValues,
      allValues,
    ],
    // `varchar(n)` and `character(n)` have the same domain.
    [varchar, undefined, stringValue, within({ maxLength: 10 }, stringValue)],
    [{ kind: "text" }, undefined, stringValue, stringValue],
    [uuid, undefined, stringValue, stringValue],
    // The built-in types `pg` returns as strings (inet, money, bit, xml, …) are labelled texts.
    [{ class: "postgresql:inet", kind: "text" }, undefined, stringValue, stringValue],
    [{ class: "postgresql:money", kind: "text" }, undefined, stringValue, stringValue],
    [enumeration, undefined, draftOrSent, draftOrSent],
    [
      { ...enumeration, maxLength: 5 },
      { types: { allowedValues: "kind" } },
      stringValue,
      stringValue,
    ],
    [
      varchar,
      { types: { byKind: { text: { value: externalValue } } } },
      externalValue,
      externalValue,
    ],
    [listOf(pgSmallint, false), undefined, array(numberValue), array(numberValue)],
    [
      mapOf(varchar, varchar, false),
      undefined,
      entries(stringValue, stringValue),
      entries(stringValue, stringValue),
    ],
  ] as const) {
    assert.deepEqual(operationsOf(columnType(domain), options), readAndWrite(select, write));
    // Without limits every operation has the shape of the read.
    assert.deepEqual(
      operationsOf(columnType(domain), { ...options, limits: false }),
      everywhere(select),
    );
  }
});

test("a kind policy union is limited member by member", () => {
  const union = (...members: TypeScriptValueType[]) => ({ kind: "union", members }) as never;
  const options = {
    types: { byKind: { integer: { value: { kind: "union", members: ["number", "string"] } } } },
  };
  assert.deepEqual(
    operationsOf(columnType(pgSmallint), options),
    readAndWrite(
      union(numberValue, stringValue),
      union(
        within({ integer: true, maximum: "32767", minimum: "-32768" }),
        within({ decimal: { digits: 5, scale: 0 } }, stringValue),
      ),
    ),
  );
});

test("SQLite writes carry the limits of declared types", () => {
  const sqliteInteger = pgBigint;
  const sqliteReal: SemanticValueDomain = {
    kind: "real",
    nonFinite: infinities,
    precision: { digits: 53, radix: 2 },
  };
  const otherText: SemanticValueDomain = { class: "sqlite:non-numeric", kind: "text" };
  const loose = columnType(sqliteInteger, [sqliteInteger, sqliteReal, otherText, binary]);
  assert.deepEqual(operationsOf(loose), readAndWrite(numberValue, within({ integer: true })));
  assert.deepEqual(
    operationsOf(columnType(sqliteReal, [sqliteReal, otherText, binary])),
    everywhere(numberWith(infinities)),
  );
  // Only the declared domain of `VARCHAR(10)` has a length.
  const sqliteVarchar = columnType(varchar, [{ kind: "text" }, binary]);
  assert.deepEqual(
    operationsOf(sqliteVarchar),
    readAndWrite(stringValue, within({ maxLength: 10 }, stringValue)),
  );
  assert.deepEqual(
    operationsOf(sqliteVarchar, { mode: "conservative" }),
    everywhere({ kind: "union", members: [bytesValue, stringValue] }),
  );
});

test("merged members keep limits only when every domain gives the same ones", () => {
  const conservative = { mode: "conservative" };
  const merged = (...domains: SemanticValueDomain[]) =>
    operationsOf(columnType(null, domains), conservative);
  const sqliteReal: SemanticValueDomain = { kind: "real", nonFinite: infinities };
  const merges = everywhere(numberWith(infinities));
  assert.deepEqual(merged(pgBigint, sqliteReal), merges);
  assert.deepEqual(merged(sqliteReal, pgBigint), merges);
  const limitedText = within({ maxLength: 10 }, stringValue);
  assert.deepEqual(merged(varchar, { ...varchar }), readAndWrite(stringValue, limitedText));
  assert.deepEqual(merged(varchar, { kind: "text", maxLength: 20 }), everywhere(stringValue));
  // One domain without limits drops them for good.
  assert.deepEqual(merged(varchar, { kind: "text" }, varchar), everywhere(stringValue));
});

test("a column override gets no limits", () => {
  const selector = { key: "value", table: { name: "records" } };
  assert.deepEqual(
    operationsOf(columnType(pgSmallint), { columns: [{ selector, types: { value: "number" } }] }),
    everywhere(numberValue),
  );
});

test("a branded key and a foreign key to it are limited around the one named type", () => {
  const input = references(pgInt, pgSmallint);
  const { schema: mapped } = Effect.runSync(mapper.map(input, {}));
  assert.deepEqual(mapped.namedTypes, [
    { id: rootId, name: "rootID", value: { base: numberValue, identity: rootId, kind: "brand" } },
  ]);
  const values = mapped.relations.map((relation) => {
    assert.ok(relation.status === "mapped");
    const { insert, select, update } = relation.columns[0]!;
    assert.ok(insert.allowed && update.allowed);
    return [select, insert.value, update.value];
  });
  const written = (minimum: string, maximum: string) =>
    readAndWrite(rootRef, within({ integer: true, maximum, minimum }, rootRef));
  assert.deepEqual(values, [written("-2147483648", "2147483647"), written("-32768", "32767")]);
  Effect.runSync(decodeTypeScriptApplicationSchema(mapped));
});

test("the mapper input decoder keeps a text domain's length and class", () => {
  const input = schema(column("value", { type: columnType(uuid) }));
  assert.deepEqual(Effect.runSync(mapper.decodeInput(input)), input);
  const empty = schema(column("value", { type: columnType({ kind: "text", maxLength: 0 }) }));
  assert.equal(Effect.runSync(Effect.flip(mapper.decodeInput(empty))).code, "invalid-input");
});

test("the contract carries the database's facts unchanged, columns by their property names", async () => {
  const accounts = { catalog: "Tenant", name: "accounts", schema: "main" };
  const articles = { catalog: "Tenant", name: "articles", schema: "main" };
  const of = (table: typeof accounts, key: string, overrides: Partial<SemanticColumn> = {}) =>
    column(key, { identity: { key, table }, ...overrides });
  const input: SemanticDatabaseSchema = {
    dialect: "postgresql",
    relations: [
      {
        columns: [of(accounts, "id")],
        foreignKeys: [],
        identity: accounts,
        keys: [{ columns: ["id"], kind: "primary" }],
        kind: "table",
        name: "accounts",
        status: "resolved",
      },
      {
        columns: [
          of(articles, "id"),
          of(articles, "slug", { type: columnType(text) }),
          of(articles, "account_id"),
        ],
        foreignKeys: [
          {
            columns: ["account_id"],
            name: "author",
            target: { columns: ["id"], status: "resolved", table: accounts },
          },
        ],
        identity: articles,
        keys: [
          { columns: ["slug"], kind: "unique" },
          { columns: ["id"], kind: "primary" },
        ],
        kind: "table",
        name: "articles",
        status: "resolved",
      },
    ],
  };
  const { schema } = await Effect.runPromise(mapper.map(input, {}));
  assert.equal(schema.dialect, "postgresql");
  const [, table] = schema.relations;
  assert.equal(table?.status, "mapped");
  // Keys primary first; the column keys of the facts become the columns' property names.
  assert.deepEqual(table.keys, [
    { columns: ["ID"], kind: "primary" },
    { columns: ["SLUG"], kind: "unique" },
  ]);
  // A foreign key with its constraint's name.
  assert.deepEqual(table.foreignKeys, [
    { columns: ["ACCOUNT_ID"], name: "author", target: { columns: ["ID"], table: accounts } },
  ]);
  assert.deepEqual(
    table.columns.map((item) => [item.propertyName, item.database.declared]),
    [
      ["ID", known(integer)],
      ["SLUG", known(text)],
      ["ACCOUNT_ID", known(integer)],
    ],
  );
  // The contract decodes back to itself.
  assert.deepEqual(await Effect.runPromise(decodeTypeScriptApplicationSchema(schema)), schema);
});
