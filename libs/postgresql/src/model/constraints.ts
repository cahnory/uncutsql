import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { Constraint, DatabaseTable, SchemaValue } from "@uncutsql/core";

import type {
  ColumnConstraint,
  ConstraintIndexParameters,
  Deferrability,
  ExcludeElement,
  ExcludeTableConstraint,
  IdentityOption,
  ReferenceClause,
  TableConstraint,
} from "../codecs/create-table/types.ts";
import { defaultNamespace } from "./identity.ts";
import { indexTermModel, indexTermSyntax } from "./indexes.ts";
import type { ColumnTypes } from "./indexes.ts";
import type { ClassScope } from "./operator-classes.ts";
import { defaultSyntax, sequenceProperties } from "./sequences.ts";
import { indexStorageParameters, textParameters } from "./storage-parameters.ts";
import { defaultTablespace } from "./table-options.ts";
import {
  actionTriggersKey,
  checkTriggersKey,
  internalStateKeys,
  recheckTriggerKey,
} from "./trigger-states.ts";

/*
 * Constraints of ADR 0003 Decision 5: `kind` is the AST tag and `properties` its semantic fields.
 * Spellings that mean the same thing give equal properties: defaults (`MATCH SIMPLE`,
 * `NO ACTION`, `NULLS DISTINCT`, `NOT DEFERRABLE`, `INITIALLY IMMEDIATE`, `NO MINVALUE`,
 * `NO MAXVALUE`, `NO CYCLE`) are omitted, `INITIALLY DEFERRED` implies `deferrable`, sequence
 * values are canonical integers, and a referenced table always has its schema. `notValid`,
 * `notEnforced` and `noInherit` are `true` or absent (ADR 0056 Decisions 2.4 and 8): PostgreSQL
 * stores a `NOT ENFORCED` constraint as not valid, so `notEnforced` comes with `notValid`. Expressions are
 * their AST values, which hold no source positions.
 */

/** The model kind of a column's `COLLATE` clause, the first constraint of its column. */
export const collateKind = "Collate";

/**
 * The column properties of ADR 0056 Decision 2, each an entry right after `Collate` in this order
 * and absent when it holds PostgreSQL's default: `Storage` {storage}, `Compression` {method},
 * `Statistics` {target} and `Options` {options}, the `name=value` texts of `attoptions` sorted by
 * code point.
 */
export const storageKind = "Storage";
export const compressionKind = "Compression";
export const statisticsKind = "Statistics";
export const optionsKind = "Options";
/** The `OPTIONS` of a column of a foreign table (ADR 0073 Decision 9.1): `options`, `{ name, value }` in written order. */
export const fdwOptionsKind = "FdwOptions";

/**
 * The inheritance of a column (ADR 0056 Decision 4.6), the last leading entry: `count` is the
 * number of direct parents that hold the column (`attinhcount`), `local: true` that the table
 * declares it too (`attislocal`). A column that is local only has no entry.
 */
export const inheritedKind = "Inherited";

const leadingKinds: readonly string[] = [
  collateKind,
  storageKind,
  compressionKind,
  statisticsKind,
  optionsKind,
  fdwOptionsKind,
  inheritedKind,
];

/** Whether a column entry of this kind comes before the constraints: collation or a property. */
export const isLeadingKind = (kind: string): boolean => leadingKinds.includes(kind);

/** The column properties of a column, `Collate` apart, in their order. */
export const columnPropertyEntries = (constraints: readonly Constraint[]): readonly Constraint[] =>
  constraints.filter((item) => isLeadingKind(item.kind) && item.kind !== collateKind);

/**
 * The constraints of a column with its entry of `kind` replaced by `entry`, or removed when
 * `entry` is absent, kept in the order of the leading entries.
 */
export const withLeadingEntry = (
  constraints: readonly Constraint[],
  kind: string,
  entry: Constraint | undefined,
): readonly Constraint[] => {
  const leading = [
    ...constraints.filter((item) => isLeadingKind(item.kind) && item.kind !== kind),
    ...(entry === undefined ? [] : [entry]),
  ].toSorted((a, b) => leadingKinds.indexOf(a.kind) - leadingKinds.indexOf(b.kind));
  return [...leading, ...constraints.filter((item) => !isLeadingKind(item.kind))];
};

type Properties = { [key: string]: SchemaValue };

const value = (item: unknown): SchemaValue => item as SchemaValue;

/** The `deferrable` and `initially` properties of a constraint's attributes. */
export const deferrabilityProperties = (constraint: Deferrability): Properties => ({
  ...(constraint.deferrable === true || constraint.initially === "DEFERRED"
    ? { deferrable: true }
    : {}),
  ...(constraint.initially === "DEFERRED" ? { initially: "DEFERRED" } : {}),
});

const reference = (clause: ReferenceClause): Properties => ({
  schema: clause.schema ?? defaultNamespace,
  table: clause.table,
  ...(clause.match === "FULL" ? { match: "FULL" } : {}),
  ...(clause.onDelete === undefined || clause.onDelete === "NO ACTION"
    ? {}
    : { onDelete: clause.onDelete }),
  ...(clause.onDeleteColumns === undefined ? {} : { onDeleteColumns: [...clause.onDeleteColumns] }),
  ...(clause.onUpdate === undefined || clause.onUpdate === "NO ACTION"
    ? {}
    : { onUpdate: clause.onUpdate }),
});

/** `NOT VALID` and `NOT ENFORCED`, which PostgreSQL stores as not valid too. */
const validity = (item: { readonly enforced?: boolean; readonly notValid?: true }): Properties => ({
  ...(item.notValid === true || item.enforced === false ? { notValid: true } : {}),
  ...(item.enforced === false ? { notEnforced: true } : {}),
});

const inheritance = (item: { readonly noInherit?: true }): Properties =>
  item.noInherit === true ? { noInherit: true } : {};

/** The index clauses of a key written on its own. */
type KeyIndex = ConstraintIndexParameters & { readonly include?: readonly string[] };

/** The access method of a key's index: `WITHOUT OVERLAPS` makes it a GiST index. */
const keyMethod = (item: { readonly withoutOverlaps?: true }): string =>
  item.withoutOverlaps === undefined ? "btree" : "gist";

/** PostgreSQL's refusal of the `WITH (…)` list of a key's index, or `undefined` when it holds. */
export const constraintIndexRefusal = (
  item: ColumnConstraint | TableConstraint,
  like?: string,
): string | undefined => {
  if (
    (item._tag !== "PrimaryKey" && item._tag !== "Unique" && item._tag !== "Exclude") ||
    item.parameters === undefined
  ) {
    return undefined;
  }
  const checked = indexStorageParameters(
    item._tag === "Exclude"
      ? (item.method ?? "btree")
      : keyMethod(item as { readonly withoutOverlaps?: true }),
    item.parameters,
    item._tag === "Exclude" ? like : undefined,
  );
  return "refusal" in checked ? checked.refusal : undefined;
};

/**
 * The index properties of a key (ADR 0056 Decision 2.1): `include` in written order, `parameters`
 * as the checked `name=value` texts of `reloptions`, and `tablespace`; each is absent when empty or
 * default. A bad list is refused by `constraintIndexRefusal` before the model is built.
 */
const keyIndex = (item: KeyIndex, method = "btree", like?: string): Properties => {
  const checked =
    item.parameters === undefined
      ? undefined
      : indexStorageParameters(method, item.parameters, like);
  const parameters = checked !== undefined && "parameters" in checked ? checked.parameters : [];
  return {
    ...(item.include === undefined || item.include.length === 0
      ? {}
      : { include: [...item.include] }),
    ...(parameters.length === 0 ? {} : { parameters: [...parameters] }),
    ...(item.tablespace === undefined || item.tablespace === defaultTablespace
      ? {}
      : { tablespace: item.tablespace }),
  };
};

/** `withoutOverlaps` of a key: the temporal column, the last of its columns. */
const periodKey = (item: {
  readonly columns: readonly string[];
  readonly withoutOverlaps?: true;
}): Properties =>
  item.withoutOverlaps === true && item.columns.length > 0
    ? { withoutOverlaps: item.columns[item.columns.length - 1]! }
    : {};

const named = (constraint: { readonly name?: string }): Properties =>
  constraint.name === undefined ? {} : { name: constraint.name };

const constraint = (kind: string, properties: Properties): Constraint => ({ kind, properties });

/** Whether a constraint of this kind has an index of its own, named as the constraint. */
export const hasOwnIndex = (kind: string): boolean =>
  kind === "Exclude" || kind === "PrimaryKey" || kind === "Unique";

/** The model of a column constraint. Identity columns keep their generation and sequence options. */
export const columnConstraintModel = (item: ColumnConstraint): Constraint => {
  switch (item._tag) {
    case "Null":
    case "NotNull":
      return constraint(item._tag, {
        ...named(item),
        ...(item._tag === "NotNull" ? inheritance(item) : {}),
      });
    case "PrimaryKey":
      return constraint(item._tag, {
        ...named(item),
        ...keyIndex(item),
        ...deferrabilityProperties(item),
      });
    case "Check":
      return constraint(item._tag, {
        ...named(item),
        expression: value(item.expression),
        ...inheritance(item),
        ...validity(item),
      });
    case "Default":
      return constraint(item._tag, { ...named(item), expression: value(item.expression) });
    case "Generated":
      return constraint(item._tag, {
        ...named(item),
        expression: value(item.expression),
        storage: item.storage,
      });
    case "Identity":
      return constraint(item._tag, {
        ...named(item),
        generation: item.generation,
        ...sequenceProperties(item.options),
      });
    case "Unique":
      return constraint(item._tag, {
        ...named(item),
        ...(item.nulls === "NOT DISTINCT" ? { nulls: "NOT DISTINCT" } : {}),
        ...keyIndex(item),
        ...deferrabilityProperties(item),
      });
    case "References":
      return constraint(item._tag, {
        ...named(item),
        ...reference(item),
        ...(item.column === undefined ? {} : { column: item.column }),
        ...deferrabilityProperties(item),
        ...validity(item),
      });
  }
};

/** The model of one element of `EXCLUDE`: its index term and the operator as written. */
const excludeElementModel = (
  method: string,
  element: ExcludeElement,
  columnTypes: ColumnTypes,
  declared: ClassScope | undefined,
): SchemaValue => ({
  ...(indexTermModel(method, element, columnTypes, declared) as Properties),
  operator: element.operator.operator,
  ...(element.operator.schema === undefined ? {} : { operatorSchema: element.operator.schema }),
});

/**
 * The model of a table constraint. `columnTypes` gives the column types of its table for the
 * operator classes of `EXCLUDE`, which the model omits when they are the default.
 */
export const tableConstraintModel = (
  item: TableConstraint,
  columnTypes: ColumnTypes = () => undefined,
  like?: string,
  declared?: ClassScope,
): Constraint => {
  switch (item._tag) {
    case "Exclude": {
      const method = item.method ?? "btree";
      return constraint(item._tag, {
        ...named(item),
        elements: item.elements.map((element) =>
          excludeElementModel(method, element, columnTypes, declared),
        ),
        ...(method === "btree" ? {} : { method }),
        ...keyIndex(item, method, like),
        ...(item.where === undefined ? {} : { where: value(item.where) }),
        ...deferrabilityProperties(item),
      });
    }
    case "Check":
      return constraint(item._tag, {
        ...named(item),
        expression: value(item.expression),
        ...inheritance(item),
        ...validity(item),
      });
    case "NotNull":
      // The column's own `NotNull` entry: the caller merges it (`column` names the column).
      return constraint(item._tag, {
        ...named(item),
        ...inheritance(item),
        ...(item.notValid === true ? { notValid: true } : {}),
      });
    case "PrimaryKey":
      return constraint(item._tag, {
        ...named(item),
        columns: [...item.columns],
        ...periodKey(item),
        ...keyIndex(item, keyMethod(item)),
        ...deferrabilityProperties(item),
      });
    case "Unique":
      return constraint(item._tag, {
        ...named(item),
        columns: [...item.columns],
        ...periodKey(item),
        ...(item.nulls === "NOT DISTINCT" ? { nulls: "NOT DISTINCT" } : {}),
        ...keyIndex(item, keyMethod(item)),
        ...deferrabilityProperties(item),
      });
    case "ForeignKey":
      return constraint(item._tag, {
        ...named(item),
        columns: [...item.columns],
        ...(item.period === true ? { period: true } : {}),
        ...reference(item),
        ...(item.referencedColumns === undefined
          ? {}
          : { referencedColumns: [...item.referencedColumns] }),
        ...deferrabilityProperties(item),
        ...validity(item),
      });
  }
};

/** The constraint of a new table: valid even when `NOT VALID` is written, unless it is not enforced. */
export const createdValid = (item: Constraint): Constraint => {
  if (item.properties["notValid"] !== true || item.properties["notEnforced"] === true) {
    return item;
  }
  const { notValid: _valid, ...rest } = item.properties;
  return { ...item, properties: rest };
};

/** The names referred to by a constraint model: its own name and the names it references. */
export const constraintNames = (item: Constraint): readonly string[] =>
  [
    "name",
    "schema",
    "table",
    "column",
    "collation",
    "columns",
    "include",
    "onDeleteColumns",
    "referencedColumns",
    "withoutOverlaps",
  ].flatMap((key) => {
    const property = item.properties[key];
    return typeof property === "string"
      ? [property]
      : Array.isArray(property)
        ? property.filter((name): name is string => typeof name === "string")
        : [];
  });

/** The target of a foreign key of a table. */
export interface ForeignKeyReference {
  /** The state of its triggers on the referenced table; absent in `origin` mode. */
  readonly actionTriggers?: string;
  /** The state of its triggers on the referencing table; absent in `origin` mode. */
  readonly checkTriggers?: string;
  /** The referencing column, for a column constraint. */
  readonly column?: string;
  /** The referencing columns. */
  readonly columns: readonly string[];
  /** The constraint of the model. */
  readonly constraint: Constraint;
  /** `true` for a `NOT ENFORCED` key: it runs no check and no action. */
  readonly notEnforced?: true;
  /** Absent for `NO ACTION`. */
  readonly onDelete?: string;
  /** The referencing columns `SET NULL` and `SET DEFAULT` write on delete; absent for all of them. */
  readonly onDeleteColumns?: readonly string[];
  readonly onUpdate?: string;
  /** `true` for a `PERIOD` foreign key: the last column of each list is the temporal one. */
  readonly period?: true;
  /** The referenced columns as listed; empty for the primary key of the target. */
  readonly referenced: readonly string[];
  readonly target: { readonly name: string; readonly schema: string };
}

/** The foreign keys of a table model, column constraints first. */
export const foreignKeyReferences = (table: DatabaseTable): readonly ForeignKeyReference[] => {
  const of = (item: Constraint, column?: string): ForeignKeyReference => {
    const properties = item.properties;
    const referenced =
      item.kind === "References" ? properties["column"] : properties["referencedColumns"];
    const { actionTriggers, checkTriggers, onDelete, onDeleteColumns, onUpdate } = properties as {
      actionTriggers?: string;
      checkTriggers?: string;
      onDelete?: string;
      onDeleteColumns?: readonly string[];
      onUpdate?: string;
    };
    return {
      ...(actionTriggers === undefined ? {} : { actionTriggers }),
      ...(checkTriggers === undefined ? {} : { checkTriggers }),
      ...(column === undefined ? {} : { column }),
      columns:
        column === undefined ? (properties["columns"] as unknown as readonly string[]) : [column],
      constraint: item,
      ...(properties["notEnforced"] === true ? { notEnforced: true as const } : {}),
      ...(onDelete === undefined ? {} : { onDelete }),
      ...(onDeleteColumns === undefined ? {} : { onDeleteColumns }),
      ...(onUpdate === undefined ? {} : { onUpdate }),
      ...(properties["period"] === true ? { period: true as const } : {}),
      referenced:
        referenced === undefined ? [] : ([referenced].flat() as unknown as readonly string[]),
      target: { name: properties["table"] as string, schema: properties["schema"] as string },
    };
  };
  return [
    ...(table.columns ?? []).flatMap((column) =>
      (column.constraints ?? [])
        .filter((item) => item.kind === "References")
        .map((item) => of(item, column.name)),
    ),
    ...(table.constraints ?? [])
      .filter((item) => item.kind === "ForeignKey")
      .map((item) => of(item)),
  ];
};

// From the model back to the AST.

const deferrabilityKeys = ["deferrable", "initially"];
const validityKeys = ["notEnforced", "notValid"];
const keyIndexKeys = ["dependsOn", "parameters", "tablespace"];
const referenceKeys = ["schema", "table", "match", "onDelete", "onDeleteColumns", "onUpdate"];
const foreignKeyStateKeys = [checkTriggersKey, actionTriggersKey];
const sequenceKeys = [
  "start",
  "increment",
  "minValue",
  "maxValue",
  "cache",
  "cycle",
  "sequenceName",
  "sequencePersistence",
];

/** The properties each kind may hold. Anything else is refused rather than dropped. */
const columnKinds: Readonly<Record<string, readonly string[]>> = {
  Check: ["expression", "noInherit", ...validityKeys],
  Default: ["expression"],
  Generated: ["expression", "storage"],
  Identity: ["generation", ...sequenceKeys],
  NotNull: ["noInherit", "notValid"],
  Null: [],
  PrimaryKey: [...keyIndexKeys, ...deferrabilityKeys, recheckTriggerKey],
  References: [
    ...referenceKeys,
    "column",
    ...deferrabilityKeys,
    ...validityKeys,
    ...foreignKeyStateKeys,
  ],
  Unique: ["nulls", ...keyIndexKeys, ...deferrabilityKeys, recheckTriggerKey],
};

const tableKinds: Readonly<Record<string, readonly string[]>> = {
  Check: ["expression", "noInherit", ...validityKeys],
  Exclude: [
    "elements",
    "include",
    "method",
    "where",
    ...keyIndexKeys,
    ...deferrabilityKeys,
    recheckTriggerKey,
  ],
  ForeignKey: [
    "columns",
    "period",
    ...referenceKeys,
    "referencedColumns",
    ...deferrabilityKeys,
    ...validityKeys,
    ...foreignKeyStateKeys,
  ],
  PrimaryKey: [
    "columns",
    "include",
    "withoutOverlaps",
    ...keyIndexKeys,
    ...deferrabilityKeys,
    recheckTriggerKey,
  ],
  Unique: [
    "columns",
    "include",
    "nulls",
    "withoutOverlaps",
    ...keyIndexKeys,
    ...deferrabilityKeys,
    recheckTriggerKey,
  ],
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const checked = (
  item: Constraint,
  kinds: Readonly<Record<string, readonly string[]>>,
  place: string,
): Effect.Effect<Properties, EncodeError> => {
  if (
    item === null ||
    typeof item !== "object" ||
    typeof item.kind !== "string" ||
    !Object.hasOwn(kinds, item.kind)
  ) {
    return refuse(`Database model contains a ${place} constraint kind unsupported by PostgreSQL`);
  }
  const allowed = ["name", ...kinds[item.kind]!];
  const unknown = Object.keys(item.properties ?? {}).filter((key) => !allowed.includes(key));
  return unknown.length
    ? refuse(
        `${item.kind} constraint has properties unsupported by PostgreSQL: ${unknown.join(", ")}`,
      )
    : // The trigger states are written by statements of their own (`stateStatements`).
      Effect.succeed(
        Object.fromEntries(
          Object.entries(item.properties ?? {}).filter(([key]) => !internalStateKeys.includes(key)),
        ),
      );
};

/**
 * The validity keys as the AST has them: `notEnforced` is `enforced: false`, which also stores the
 * constraint as not valid, and a lone `notValid` is `NOT VALID`, which a column constraint cannot
 * say.
 */
const validitySyntax = (
  properties: Properties,
  inline: boolean,
): Effect.Effect<Properties, EncodeError> => {
  const { notEnforced, notValid, ...rest } = properties;
  if (inline && notValid === true && notEnforced !== true) {
    return refuse("A constraint written inside a column definition cannot be NOT VALID");
  }
  return Effect.succeed({
    ...rest,
    ...(notEnforced === true ? { enforced: false } : notValid === true ? { notValid: true } : {}),
  });
};

/** The stored `name=value` texts of `parameters` as the parameters the AST holds; the tablespace is checked. */
const keyIndexSyntax = (written: Properties): Effect.Effect<Properties, EncodeError> => {
  // `dependsOn` is written by an `ALTER INDEX` of its own.
  const { dependsOn: _dependsOn, ...properties } = written;
  const { parameters, tablespace } = properties;
  if (
    tablespace !== undefined &&
    (typeof tablespace !== "string" || tablespace === "" || tablespace === defaultTablespace)
  ) {
    return refuse(
      `Constraint has tablespace ${JSON.stringify(tablespace)}, which is not the name of a tablespace other than ${defaultTablespace}`,
    );
  }
  if (parameters === undefined) {
    return Effect.succeed(properties);
  }
  const parsed = textParameters(parameters);
  return parsed === undefined
    ? refuse(
        `Constraint has parameters ${JSON.stringify(parameters)}, which is not a non-empty list of name=value texts`,
      )
    : Effect.succeed({ ...properties, parameters: value(parsed) });
};

const sequenceOptions = (properties: Properties): readonly IdentityOption[] => [
  ...(properties["sequenceName"] === undefined
    ? []
    : [{ _tag: "SequenceName" as const, name: properties["sequenceName"] as string }]),
  ...(properties["sequencePersistence"] === undefined
    ? []
    : [
        {
          _tag: "Persistence" as const,
          unlogged: properties["sequencePersistence"] === "unlogged",
        },
      ]),
  ...(["start", "increment", "minValue", "maxValue", "cache"] as const).flatMap((key) =>
    properties[key] === undefined
      ? []
      : [
          {
            _tag: (
              {
                cache: "Cache",
                increment: "Increment",
                maxValue: "MaxValue",
                minValue: "MinValue",
                start: "Start",
              } as const
            )[key],
            value: properties[key] as string,
          },
        ],
  ),
  ...(properties["cycle"] === undefined
    ? []
    : [{ _tag: "Cycle" as const, cycle: properties["cycle"] as boolean }]),
];

// The shared model is extensible, so asserting an AST is confined to this adapter boundary.
// `fromDatabaseSchema` encodes, reparses and remaps every result before returning it.

/** The AST of a column constraint model (not `Collate`, which the column holds). */
export const columnConstraintSyntax = (
  item: Constraint,
): Effect.Effect<ColumnConstraint, EncodeError> =>
  Effect.flatMap(
    Effect.flatMap(checked(item, columnKinds, "column"), keyIndexSyntax),
    (checkedProperties) =>
      Effect.map(validitySyntax(checkedProperties, true), (properties) => {
        if (item.kind === "Default") {
          return {
            _tag: item.kind,
            ...properties,
            expression: defaultSyntax(properties["expression"]),
          } as unknown as ColumnConstraint;
        }
        if (item.kind !== "Identity") {
          return { _tag: item.kind, ...properties } as unknown as ColumnConstraint;
        }
        const options = sequenceOptions(properties);
        return {
          _tag: "Identity",
          generation: properties["generation"],
          ...(properties["name"] === undefined ? {} : { name: properties["name"] }),
          ...(options.length ? { options } : {}),
        } as unknown as ColumnConstraint;
      }),
  );

/** The elements of an `EXCLUDE` model as AST elements, each with its operator. */
const excludeElementsSyntax = (
  label: string,
  method: string,
  elements: unknown,
): Effect.Effect<readonly ExcludeElement[], EncodeError> =>
  !Array.isArray(elements) || elements.length === 0
    ? refuse(`${label} has elements that are not a non-empty list`)
    : Effect.forEach(elements, (element) => {
        const { operator, operatorSchema, ...term } = (element ?? {}) as Properties;
        return typeof operator !== "string" ||
          operator === "" ||
          (operatorSchema !== undefined &&
            (typeof operatorSchema !== "string" || operatorSchema === ""))
          ? refuse(`${label} has an element without an operator`)
          : Effect.map(indexTermSyntax(label, method, term), (written): ExcludeElement => ({
              ...written,
              operator: {
                operator,
                ...(operatorSchema === undefined ? {} : { schema: operatorSchema as string }),
              },
            }));
      });

/** `withoutOverlaps` as the AST has it: `true`, which the model's column must be the last one for. */
const withoutOverlapsSyntax = (properties: Properties): Effect.Effect<Properties, EncodeError> => {
  const { withoutOverlaps, ...rest } = properties;
  if (withoutOverlaps === undefined) {
    return Effect.succeed(properties);
  }
  const columns = rest["columns"];
  return Array.isArray(columns) &&
    columns.length > 1 &&
    columns[columns.length - 1] === withoutOverlaps
    ? Effect.succeed({ ...rest, withoutOverlaps: true })
    : refuse(
        `Constraint has withoutOverlaps ${JSON.stringify(withoutOverlaps)}, which is not the last of at least two columns`,
      );
};

/** The AST of a table constraint model. */
export const tableConstraintSyntax = (
  item: Constraint,
): Effect.Effect<TableConstraint, EncodeError> =>
  Effect.flatMap(Effect.flatMap(checked(item, tableKinds, "table"), keyIndexSyntax), (properties) =>
    Effect.flatMap(validitySyntax(properties, false), (marked) =>
      Effect.flatMap(withoutOverlapsSyntax(marked), (written) =>
        item.kind === "Exclude"
          ? Effect.map(
              excludeElementsSyntax(
                "Exclude constraint",
                typeof written["method"] === "string" ? written["method"] : "btree",
                written["elements"],
              ),
              (elements) =>
                ({ ...written, _tag: item.kind, elements }) as unknown as ExcludeTableConstraint,
            )
          : Effect.succeed({ _tag: item.kind, ...written } as unknown as TableConstraint),
      ),
    ),
  );
