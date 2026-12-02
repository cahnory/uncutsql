/** Serializable semantic values. Dialects normalize their details before comparison. */
export type SchemaValue =
  | null
  | boolean
  | number
  | string
  | readonly SchemaValue[]
  | { readonly [key: string]: SchemaValue };

/** Keys are already normalized by the dialect. Core never folds or resolves names. */
export interface TableIdentity {
  readonly catalog?: string;
  readonly name: string;
  readonly schema?: string;
}

export interface Constraint {
  readonly kind: string;
  readonly properties: { readonly [key: string]: SchemaValue };
}

export interface DatabaseColumn {
  readonly constraints: readonly Constraint[];
  readonly dataType: SchemaValue;
  readonly key: string;
  readonly name: string;
}

/** Standalone indexes belong to a table; keys are normalized within its namespace. */
export interface DatabaseIndex {
  readonly key: string;
  readonly name: string;
  /**
   * Namespaced keys retain vendor-specific index features without teaching core their meaning.
   * Absent and `{}` are the same value; writers omit the field when it would be empty.
   */
  readonly options?: { readonly [key: string]: SchemaValue };
  readonly terms: readonly SchemaValue[];
  readonly unique: boolean;
  readonly where: SchemaValue;
}

export interface DatabaseTable {
  readonly columns: readonly DatabaseColumn[];
  readonly constraints: readonly Constraint[];
  readonly identity: TableIdentity;
  readonly indexes?: readonly DatabaseIndex[];
  readonly name: string;
  /** Namespaced keys retain vendor-specific features without teaching core their meaning. */
  readonly options: { readonly [key: string]: SchemaValue };
}

export interface DatabaseView {
  readonly columns?: readonly string[];
  readonly identity: TableIdentity;
  readonly name: string;
  /**
   * Namespaced keys retain vendor-specific view features without teaching core their meaning.
   * Absent and `{}` are the same value; writers omit the field when it would be empty.
   */
  readonly options?: { readonly [key: string]: SchemaValue };
  readonly query: SchemaValue;
}

export interface DatabaseTrigger {
  /** Dialect-normalized timing, event, condition and ordered actions. */
  readonly definition: SchemaValue;
  readonly identity: TableIdentity;
  readonly name: string;
  /**
   * Where the name is unique. Absent: in its namespace (SQLite). `"target"`: on its target
   * (PostgreSQL), so `identity` and `target` together are the key.
   */
  readonly scope?: "target";
  /** Normalized identity of the table or view that owns this trigger. */
  readonly target: TableIdentity;
}

export interface SequenceOwner {
  /** A column key of `table`. */
  readonly column: string;
  readonly table: TableIdentity;
}

export interface DatabaseSequence {
  /**
   * Dialect-normalized data type and parameters. Core compares it with `schemaValueEqual`
   * and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly name: string;
  /** The column whose removal drops the sequence. */
  readonly owner?: SequenceOwner;
}

export interface DatabaseFunction {
  /**
   * Dialect-normalized language, arguments, result, attributes and body. Core compares it with
   * `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly name: string;
  /**
   * Dialect-normalized types of the arguments that identify the function among overloads, in
   * order. Together with `identity` it is the function's key.
   */
  readonly signature: readonly SchemaValue[];
}

/** A container of named objects one level below an optional catalog. Keys are already normalized by the dialect. */
export interface NamespaceIdentity {
  readonly catalog?: string;
  readonly name: string;
}

export interface DatabaseNamespace {
  readonly identity: NamespaceIdentity;
  readonly name: string;
  /** Namespaced keys retain vendor-specific features without teaching core their meaning. */
  readonly options: { readonly [key: string]: SchemaValue };
}

export interface DatabaseExtension {
  /** The name as the database stores it. Unique in a model. */
  readonly name: string;
  /** The namespace that holds the extension's objects; absent in dialects without namespaces. */
  readonly schema?: string;
  /** The pinned version. Absent: the server's default version at creation, never compared. */
  readonly version?: string;
}

/** A named type that holds one of an ordered list of labels. */
export interface DatabaseEnum {
  readonly identity: TableIdentity;
  readonly name: string;
  /** Labels in sort order, unique, compared exactly (case and spaces count). May be empty. */
  readonly values: readonly string[];
}

export interface DatabaseExternals {
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly enums?: readonly DatabaseEnum[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly extensions?: readonly DatabaseExtension[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly functions?: readonly DatabaseFunction[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly tables?: readonly DatabaseTable[];
}

export interface DatabaseSchema {
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly enums?: readonly DatabaseEnum[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly extensions?: readonly DatabaseExtension[];
  /**
   * Objects outside the managed scope that the model references. Diff, procedures and lowering
   * never create, alter or drop them. Absent and `{}` are the same value.
   */
  readonly externals?: DatabaseExternals;
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly functions?: readonly DatabaseFunction[];
  /** Absent means namespaces are not declared and no namespace check runs. */
  readonly namespaces?: readonly DatabaseNamespace[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly sequences?: readonly DatabaseSequence[];
  readonly tables: readonly DatabaseTable[];
  readonly triggers?: readonly DatabaseTrigger[];
  readonly views?: readonly DatabaseView[];
}

export const tableKey = (table: TableIdentity): string =>
  JSON.stringify([table.catalog ?? null, table.schema ?? null, table.name]);

export const triggerKey = (trigger: DatabaseTrigger): string =>
  trigger.scope === "target"
    ? JSON.stringify([tableKey(trigger.target), trigger.identity.name])
    : tableKey(trigger.identity);

export const functionKey = (fn: Pick<DatabaseFunction, "identity" | "signature">): string =>
  JSON.stringify([
    fn.identity.catalog ?? null,
    fn.identity.schema ?? null,
    fn.identity.name,
    fn.signature,
  ]);

/** `schema.name(type, …)` for diagnostics; signature entries that are not strings print as JSON. */
export const functionLabel = (fn: Pick<DatabaseFunction, "identity" | "signature">): string =>
  `${[fn.identity.catalog, fn.identity.schema, fn.identity.name]
    .filter((part) => part !== undefined)
    .join(".")}(${fn.signature
    .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
    .join(", ")})`;

export interface ExternalObject {
  /** Set when the external is a function. */
  readonly function?: DatabaseFunction;
  readonly identity: TableIdentity;
  /** `External table schema.name` or `External function schema.name(type, …)`. */
  readonly label: string;
}

/** The external objects of the models, tables before functions, each listed once by its key. */
export const externalObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly ExternalObject[] => {
  const found = new Map<string, ExternalObject>();
  for (const { externals } of databases) {
    for (const { identity } of externals?.tables ?? []) {
      const name = [identity.catalog, identity.schema, identity.name]
        .filter((part) => part !== undefined)
        .join(".");
      found.set(`table ${tableKey(identity)}`, { identity, label: `External table ${name}` });
    }
    for (const fn of externals?.functions ?? []) {
      found.set(`function ${functionKey(fn)}`, {
        function: fn,
        identity: fn.identity,
        label: `External function ${functionLabel(fn)}`,
      });
    }
  }
  return [...found.values()];
};

export interface EnumObject {
  readonly identity: TableIdentity;
  /** `Enum schema.name` or `External enum schema.name`. */
  readonly label: string;
}

/** The managed and external enums of the models, each listed once by its key. */
export const enumObjects = (...databases: readonly DatabaseSchema[]): readonly EnumObject[] => {
  const found = new Map<string, EnumObject>();
  for (const database of databases) {
    for (const [kind, enums] of [
      ["Enum", database.enums],
      ["External enum", database.externals?.enums],
    ] as const) {
      for (const { identity } of enums ?? []) {
        const name = [identity.catalog, identity.schema, identity.name]
          .filter((part) => part !== undefined)
          .join(".");
        found.set(tableKey(identity), { identity, label: `${kind} ${name}` });
      }
    }
  }
  return [...found.values()];
};

/** The managed and external extensions of the models, each listed once by its name. */
export const extensionObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseExtension[] => {
  const found = new Map<string, DatabaseExtension>();
  for (const database of databases) {
    for (const extension of [
      ...(database.extensions ?? []),
      ...(database.externals?.extensions ?? []),
    ]) {
      found.set(extension.name, extension);
    }
  }
  return [...found.values()];
};

export const namespaceKey = (namespace: NamespaceIdentity): string =>
  JSON.stringify([namespace.catalog ?? null, namespace.name]);

/** The namespace that contains an object, or undefined when its identity has no schema level. */
export const namespaceOf = (identity: TableIdentity): NamespaceIdentity | undefined =>
  identity.schema === undefined
    ? undefined
    : identity.catalog === undefined
      ? { name: identity.schema }
      : { catalog: identity.catalog, name: identity.schema };

/** Object property insertion order is not semantic; array order is retained. */
export const schemaValueEqual = (before: SchemaValue, after: SchemaValue): boolean => {
  if (before === after) {
    return true;
  }
  if (
    before === null ||
    after === null ||
    typeof before !== "object" ||
    typeof after !== "object"
  ) {
    return false;
  }
  if (Array.isArray(before) || Array.isArray(after)) {
    return (
      Array.isArray(before) &&
      Array.isArray(after) &&
      before.length === after.length &&
      before.every((value, index) => schemaValueEqual(value, after[index]!))
    );
  }
  const left = before as { readonly [key: string]: SchemaValue };
  const right = after as { readonly [key: string]: SchemaValue };
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && schemaValueEqual(left[key]!, right[key]!))
  );
};
