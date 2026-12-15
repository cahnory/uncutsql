import { Effect, Schema } from "effect";

import { CodegenError } from "@uncutsql/core";
import type {
  CodegenDiagnostic,
  ColumnIdentity,
  SemanticColumn,
  SemanticDatabaseSchema,
  SemanticValueDomain,
} from "@uncutsql/core";

import { defaultBrandPropertyName } from "./brand.ts";
import type { TypeScriptBrandProperty, TypeScriptNonNullValueType } from "./schema.ts";
import { external, literal, primitive } from "./value-schemas.ts";

const integer = Schema.Literals(["number", "bigint"]);
const binary = Schema.Union([Schema.Literal("Uint8Array"), external]);
const valueAtom = Schema.Union([
  Schema.Literal("Uint8Array"),
  Schema.Literal("Date"),
  primitive,
  external,
  literal,
]);
const valueType = Schema.Union([
  valueAtom,
  Schema.Struct({
    kind: Schema.Literal("union"),
    members: Schema.TupleWithRest(Schema.Tuple([valueAtom, valueAtom]), [valueAtom]),
  }),
]);
const valueSettings = Schema.Struct({
  insert: Schema.optionalKey(valueType),
  select: Schema.optionalKey(valueType),
  update: Schema.optionalKey(valueType),
  value: Schema.optionalKey(valueType),
});

type SemanticKind = SemanticValueDomain["kind"];

const kindSettings = Schema.optionalKey(valueSettings);
const byKind = Schema.Struct({
  binary: kindSettings,
  boolean: kindSettings,
  date: kindSettings,
  decimal: kindSettings,
  integer: kindSettings,
  json: kindSettings,
  list: kindSettings,
  map: kindSettings,
  opaque: kindSettings,
  real: kindSettings,
  struct: kindSettings,
  text: kindSettings,
  time: kindSettings,
  timestamp: kindSettings,
} satisfies Record<SemanticKind, typeof kindSettings>);

const qualifier = Schema.optionalKey(Schema.NullOr(Schema.String));
const columnSelector = Schema.Struct({
  key: Schema.String,
  table: Schema.Struct({
    catalog: qualifier,
    name: Schema.String,
    schema: qualifier,
  }),
});
const columnBranding = Schema.Union([Schema.Boolean, Schema.Struct({ key: Schema.String })]);
const columnOverride = Schema.Struct({
  branding: Schema.optionalKey(columnBranding),
  selector: columnSelector,
  types: Schema.optionalKey(valueSettings),
});
const mapperOptions = Schema.Struct({
  branding: Schema.optionalKey(
    Schema.Union([
      Schema.Boolean,
      Schema.Struct({
        enabled: Schema.optionalKey(Schema.Boolean),
        namespace: Schema.optionalKey(Schema.String),
        property: Schema.optionalKey(Schema.Literals(["string", "symbol"])),
        propertyName: Schema.optionalKey(Schema.String),
      }),
    ]),
  ),
  columns: Schema.optionalKey(Schema.Array(columnOverride)),
  comments: Schema.optionalKey(Schema.Boolean),
  limits: Schema.optionalKey(Schema.Boolean),
  mode: Schema.optionalKey(Schema.Literals(["conventional", "conservative"])),
  runtime: Schema.optionalKey(Schema.Literals(["javascript", "bigint"])),
  types: Schema.optionalKey(
    Schema.Struct({
      allowedValues: Schema.optionalKey(Schema.Literals(["literals", "kind"])),
      binary: Schema.optionalKey(binary),
      byKind: Schema.optionalKey(byKind),
      integer: Schema.optionalKey(integer),
    }),
  ),
});

type ColumnSelector = {
  readonly key: string;
  readonly table: {
    readonly catalog?: string | null;
    readonly name: string;
    readonly schema?: string | null;
  };
};
type ColumnBranding = boolean | { readonly key: string };
type ExternalValue = Extract<TypeScriptNonNullValueType, { kind: "external" }>;
type ValueAtom =
  | "bigint"
  | "boolean"
  | "number"
  | "string"
  | "Date"
  | "Uint8Array"
  | Extract<TypeScriptNonNullValueType, { kind: "external" | "literal" }>;
type ValueOperation = "select" | "insert" | "update";
type ValueOption =
  | ValueAtom
  | { readonly kind: "union"; readonly members: readonly [ValueAtom, ValueAtom, ...ValueAtom[]] };
type ValuePolicy = Readonly<Record<ValueOperation, TypeScriptNonNullValueType | undefined>>;
type ValueSettings = Readonly<Partial<Record<ValueOperation | "value", ValueOption>>>;
type ValueSource =
  | { readonly level: "override" }
  | { readonly level: "byKind" | "setting" | "runtime"; readonly note: string };
type ResolvedValue = {
  readonly source?: ValueSource;
  readonly value: TypeScriptNonNullValueType;
};

export interface TypeScriptMapperOptions {
  readonly branding?:
    | boolean
    | {
        readonly enabled?: boolean;
        readonly namespace?: string;
        /**
         * The phantom property a `Brand` carries its identity in: a string key each generated
         * module declares (default), or the `unique symbol` of `@uncutsql/typescript`, which the
         * generated modules and the application then depend on.
         */
        readonly property?: "string" | "symbol";
        /** The string key, with `property: "string"` (default `"~uncutsql/brand"`). */
        readonly propertyName?: string;
      };
  readonly columns?: readonly {
    readonly branding?: ColumnBranding;
    readonly selector: ColumnSelector;
    readonly types?: ValueSettings;
  }[];
  /** Whether table and column comments reach the mapped schema (default true). */
  readonly comments?: boolean;
  /** Whether insert and update values carry the limits of their column types (default true). */
  readonly limits?: boolean;
  readonly mode?: "conventional" | "conservative";
  readonly runtime?: "javascript" | "bigint";
  readonly types?: {
    /** How a text domain with allowed values maps: a literal union (default), or its kind policy. */
    readonly allowedValues?: "literals" | "kind";
    readonly binary?: "Uint8Array" | ExternalValue;
    readonly byKind?: Readonly<Partial<Record<SemanticKind, ValueSettings>>>;
    readonly integer?: "number" | "bigint";
  };
}

export interface ResolvedTypeScriptProfile {
  readonly allowedValues: "literals" | "kind";
  readonly branding: {
    readonly enabled: boolean;
    readonly namespace?: string;
    readonly property: TypeScriptBrandProperty;
  };
  /** A scoped opt-in, opt-out or explicit stable brand key, when configured. */
  readonly columnBranding: (identity: ColumnIdentity) => ColumnBranding | undefined;
  readonly comments: boolean;
  readonly limits: boolean;
  readonly mode: NonNullable<TypeScriptMapperOptions["mode"]>;
  /** Resolve the representation and its source. Built-in defaults have no source note. */
  readonly resolveValueType: (
    identity: ColumnIdentity,
    operation: ValueOperation,
    kind?: SemanticKind,
  ) => ResolvedValue | undefined;
  /** Application representation of a non-null value. Omission and NULL are separate policies. */
  readonly valueType: (
    identity: ColumnIdentity,
    operation: ValueOperation,
    kind?: SemanticKind,
  ) => TypeScriptNonNullValueType | undefined;
}

const decodeOptions = Schema.decodeUnknownEffect(mapperOptions, { onExcessProperty: "error" });

export const decodeTypeScriptMapperOptions = (
  value: unknown,
): Effect.Effect<TypeScriptMapperOptions, CodegenError> =>
  decodeOptions(value === undefined ? {} : value).pipe(
    Effect.mapError(
      (cause) =>
        new CodegenError({
          cause,
          code: "invalid-options",
          message: `Invalid TypeScript mapper options: ${cause.message}`,
        }),
    ),
  );

const defaults = {
  branding: true,
  comments: true,
  limits: true,
  mode: "conventional",
  runtime: "javascript",
  types: { allowedValues: "literals", binary: "Uint8Array", integer: "number" },
} as const;
const runtimeProfiles: Record<
  NonNullable<TypeScriptMapperOptions["runtime"]>,
  Pick<NonNullable<TypeScriptMapperOptions["types"]>, "binary" | "integer">
> = {
  bigint: { integer: "bigint" },
  javascript: {},
};

const columnKey = ({ key, table }: ColumnIdentity): string =>
  JSON.stringify([table.catalog ?? null, table.schema ?? null, table.name, key]);

const matchesColumn = (selector: ColumnSelector, { key, table }: ColumnIdentity): boolean =>
  key === selector.key &&
  table.name === selector.table.name &&
  (selector.table.catalog === undefined || selector.table.catalog === (table.catalog ?? null)) &&
  (selector.table.schema === undefined || selector.table.schema === (table.schema ?? null));

const toValueAtom = (value: ValueAtom): Exclude<TypeScriptNonNullValueType, { kind: "union" }> => {
  switch (value) {
    case "Date":
      return { kind: "date", name: value };
    case "Uint8Array":
      return { kind: "binary", name: value };
    default:
      return typeof value === "string" ? { kind: "primitive", name: value } : value;
  }
};

const toValueType = (value: ValueOption | undefined): TypeScriptNonNullValueType | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value.kind !== "union") {
    return toValueAtom(value);
  }
  const [first, second, ...rest] = value.members;
  return {
    kind: "union",
    members: [toValueAtom(first), toValueAtom(second), ...rest.map(toValueAtom)],
  };
};

const resolveValues = (types?: ValueSettings): ValuePolicy => {
  const value = toValueType(types?.value);
  return {
    insert: toValueType(types?.insert) ?? value,
    select: toValueType(types?.select) ?? value,
    update: toValueType(types?.update) ?? value,
  };
};

const diagnostic = (
  code: string,
  message: string,
  columns: readonly SemanticColumn[],
): CodegenDiagnostic => ({
  code,
  message,
  severity: "error",
  subjects: columns.map(({ identity }) => ({ identity, kind: "column" })),
});

/** Resolve the decoded profile against normalized semantic identities. */
export const resolveTypeScriptProfile = (
  schema: SemanticDatabaseSchema,
  options: TypeScriptMapperOptions,
): Effect.Effect<ResolvedTypeScriptProfile, CodegenError> => {
  const { runtime = defaults.runtime, types } = options;
  const runtimeProfile = runtimeProfiles[runtime];
  const {
    property: propertyKind = "string",
    propertyName,
    ...brandingOptions
  } = typeof options.branding === "boolean" ? {} : (options.branding ?? {});
  const branding = {
    enabled: typeof options.branding === "boolean" ? options.branding : defaults.branding,
    ...brandingOptions,
    property:
      propertyKind === "symbol"
        ? ({ kind: "symbol" } as const)
        : ({ kind: "string", name: propertyName ?? defaultBrandPropertyName } as const),
  };
  const diagnostics: CodegenDiagnostic[] = [];
  if (propertyKind === "symbol" && propertyName !== undefined) {
    diagnostics.push(
      diagnostic(
        "typescript-branding-conflict",
        'A brand property name requires branding.property "string": a symbol has no name.',
        [],
      ),
    );
  }
  if (propertyName === "") {
    diagnostics.push(
      diagnostic("typescript-branding-conflict", "A brand property name cannot be empty.", []),
    );
  }
  if (!branding.enabled && branding.namespace !== undefined) {
    diagnostics.push(
      diagnostic("typescript-branding-conflict", "A brand namespace requires global branding.", []),
    );
  }

  const columns = options.columns?.length
    ? schema.relations.flatMap((relation) =>
        relation.status === "resolved" ? relation.columns : [],
      )
    : [];
  const overrides = new Map<
    string,
    { readonly branding: ColumnBranding | undefined; readonly values: ValuePolicy }
  >();
  for (const [index, override] of (options.columns ?? []).entries()) {
    const location = `columns[${index}]`;
    const selector = JSON.stringify(override.selector);
    const matches = columns.filter(({ identity }) => matchesColumn(override.selector, identity));
    const [column] = matches;
    if (column === undefined) {
      diagnostics.push(
        diagnostic(
          "typescript-unknown-column",
          `${location} selector ${selector} matches no resolved column. Use normalized relation and column keys.`,
          [],
        ),
      );
      continue;
    }
    if (matches.length > 1) {
      diagnostics.push(
        diagnostic(
          "typescript-ambiguous-column",
          `${location} selector ${selector} matches multiple columns. Specify their catalog and schema keys or use null for absent qualifiers.`,
          matches,
        ),
      );
      continue;
    }
    const key = columnKey(column.identity);
    if (overrides.has(key)) {
      diagnostics.push(
        diagnostic(
          "typescript-duplicate-column",
          `${location} selects a column with an existing override. Combine the settings in one entry.`,
          [column],
        ),
      );
    }
    overrides.set(key, { branding: override.branding, values: resolveValues(override.types) });

    if (!branding.enabled && override.branding !== undefined && override.branding !== false) {
      diagnostics.push(
        diagnostic(
          "typescript-branding-conflict",
          `${location}.branding requires global branding. Enable branding or remove the column brand request.`,
          [column],
        ),
      );
    }
    for (const operation of ["insert", "update"] as const) {
      const permission = column[operation].allowed;
      if (
        override.types?.[operation] !== undefined &&
        permission.status === "known" &&
        !permission.value
      ) {
        diagnostics.push(
          diagnostic(
            "typescript-prohibited-write-override",
            `${location}.types.${operation} sets a type for a prohibited write. Remove the operation override.`,
            [column],
          ),
        );
      }
    }
  }

  if (diagnostics.length > 0) {
    return Effect.fail(
      new CodegenError({
        code: "invalid-options",
        diagnostics,
        message: "Invalid TypeScript mapping profile",
      }),
    );
  }

  const kindPolicies = new Map(
    Object.entries(types?.byKind ?? {}).map(([kind, settings]) => [kind, resolveValues(settings)]),
  );
  const fallback = (kind: "integer" | "binary"): ResolvedValue => {
    const setting = types?.[kind];
    if (setting !== undefined) {
      return { source: { level: "setting", note: `types.${kind}` }, value: toValueAtom(setting) };
    }
    const runtimeValue = runtimeProfile[kind];
    if (runtimeValue !== undefined) {
      return {
        source: { level: "runtime", note: `runtime profile ${runtime}` },
        value: toValueAtom(runtimeValue),
      };
    }
    return { value: toValueAtom(defaults.types[kind]) };
  };
  const fallbacks = { binary: fallback("binary"), integer: fallback("integer") };
  const resolveValueType: ResolvedTypeScriptProfile["resolveValueType"] = (
    identity,
    operation,
    kind,
  ) => {
    const override = overrides.get(columnKey(identity))?.values[operation];
    if (override !== undefined) {
      return { source: { level: "override" }, value: override };
    }
    if (kind === undefined) {
      return undefined;
    }
    const kindValue = kindPolicies.get(kind)?.[operation];
    if (kindValue !== undefined) {
      return { source: { level: "byKind", note: `types.byKind.${kind}` }, value: kindValue };
    }
    return kind === "integer" || kind === "binary" ? fallbacks[kind] : undefined;
  };
  return Effect.succeed({
    allowedValues: types?.allowedValues ?? defaults.types.allowedValues,
    branding,
    columnBranding: (identity) => overrides.get(columnKey(identity))?.branding,
    comments: options.comments ?? defaults.comments,
    limits: options.limits ?? defaults.limits,
    mode: options.mode ?? defaults.mode,
    resolveValueType,
    valueType: (identity, operation, kind) => resolveValueType(identity, operation, kind)?.value,
  });
};
