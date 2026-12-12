import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { Constraint, DatabaseTable, SchemaValue } from "@uncutsql/core";

import type {
  ColumnConstraint,
  Deferrability,
  IdentityOption,
  ReferenceClause,
  TableConstraint,
} from "../codecs/create-table/types.ts";
import { defaultNamespace } from "./identity.ts";
import { defaultSyntax, sequenceProperties } from "./sequences.ts";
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
 * values are canonical integers, and a referenced table always has its schema. Expressions are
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

const leadingKinds: readonly string[] = [
  collateKind,
  storageKind,
  compressionKind,
  statisticsKind,
  optionsKind,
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

const deferrability = (constraint: Deferrability): Properties => ({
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
  ...(clause.onUpdate === undefined || clause.onUpdate === "NO ACTION"
    ? {}
    : { onUpdate: clause.onUpdate }),
});

const named = (constraint: { readonly name?: string }): Properties =>
  constraint.name === undefined ? {} : { name: constraint.name };

const constraint = (kind: string, properties: Properties): Constraint => ({ kind, properties });

/** The model of a column constraint. Identity columns keep their generation and sequence options. */
export const columnConstraintModel = (item: ColumnConstraint): Constraint => {
  switch (item._tag) {
    case "Null":
    case "NotNull":
    case "PrimaryKey":
      return constraint(item._tag, {
        ...named(item),
        ...(item._tag === "PrimaryKey" ? deferrability(item) : {}),
      });
    case "Check":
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
        ...deferrability(item),
      });
    case "References":
      return constraint(item._tag, {
        ...named(item),
        ...reference(item),
        ...(item.column === undefined ? {} : { column: item.column }),
        ...deferrability(item),
      });
  }
};

/** The model of a table constraint. */
export const tableConstraintModel = (item: TableConstraint): Constraint => {
  switch (item._tag) {
    case "Check":
      return constraint(item._tag, { ...named(item), expression: value(item.expression) });
    case "PrimaryKey":
      return constraint(item._tag, {
        ...named(item),
        columns: [...item.columns],
        ...deferrability(item),
      });
    case "Unique":
      return constraint(item._tag, {
        ...named(item),
        columns: [...item.columns],
        ...(item.nulls === "NOT DISTINCT" ? { nulls: "NOT DISTINCT" } : {}),
        ...deferrability(item),
      });
    case "ForeignKey":
      return constraint(item._tag, {
        ...named(item),
        columns: [...item.columns],
        ...reference(item),
        ...(item.referencedColumns === undefined
          ? {}
          : { referencedColumns: [...item.referencedColumns] }),
        ...deferrability(item),
      });
  }
};

/** The names referred to by a constraint model: its own name and the names it references. */
export const constraintNames = (item: Constraint): readonly string[] =>
  ["name", "schema", "table", "column", "collation", "columns", "referencedColumns"].flatMap(
    (key) => {
      const property = item.properties[key];
      return typeof property === "string"
        ? [property]
        : Array.isArray(property)
          ? property.filter((name): name is string => typeof name === "string")
          : [];
    },
  );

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
  /** Absent for `NO ACTION`. */
  readonly onDelete?: string;
  readonly onUpdate?: string;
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
    const { actionTriggers, checkTriggers, onDelete, onUpdate } = properties as {
      actionTriggers?: string;
      checkTriggers?: string;
      onDelete?: string;
      onUpdate?: string;
    };
    return {
      ...(actionTriggers === undefined ? {} : { actionTriggers }),
      ...(checkTriggers === undefined ? {} : { checkTriggers }),
      ...(column === undefined ? {} : { column }),
      columns:
        column === undefined ? (properties["columns"] as unknown as readonly string[]) : [column],
      ...(onDelete === undefined ? {} : { onDelete }),
      ...(onUpdate === undefined ? {} : { onUpdate }),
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
const referenceKeys = ["schema", "table", "match", "onDelete", "onUpdate"];
const foreignKeyStateKeys = [checkTriggersKey, actionTriggersKey];
const sequenceKeys = [
  "start",
  "increment",
  "minValue",
  "maxValue",
  "cache",
  "cycle",
  "sequenceName",
];

/** The properties each kind may hold. Anything else is refused rather than dropped. */
const columnKinds: Readonly<Record<string, readonly string[]>> = {
  Check: ["expression"],
  Default: ["expression"],
  Generated: ["expression", "storage"],
  Identity: ["generation", ...sequenceKeys],
  NotNull: [],
  Null: [],
  PrimaryKey: [...deferrabilityKeys, recheckTriggerKey],
  References: [...referenceKeys, "column", ...deferrabilityKeys, ...foreignKeyStateKeys],
  Unique: ["nulls", ...deferrabilityKeys, recheckTriggerKey],
};

const tableKinds: Readonly<Record<string, readonly string[]>> = {
  Check: ["expression"],
  ForeignKey: [
    "columns",
    ...referenceKeys,
    "referencedColumns",
    ...deferrabilityKeys,
    ...foreignKeyStateKeys,
  ],
  PrimaryKey: ["columns", ...deferrabilityKeys, recheckTriggerKey],
  Unique: ["columns", "nulls", ...deferrabilityKeys, recheckTriggerKey],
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

const sequenceOptions = (properties: Properties): readonly IdentityOption[] => [
  ...(properties["sequenceName"] === undefined
    ? []
    : [{ _tag: "SequenceName" as const, name: properties["sequenceName"] as string }]),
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
  Effect.map(checked(item, columnKinds, "column"), (properties) => {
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
  });

/** The AST of a table constraint model. */
export const tableConstraintSyntax = (
  item: Constraint,
): Effect.Effect<TableConstraint, EncodeError> =>
  Effect.map(
    checked(item, tableKinds, "table"),
    (properties) => ({ _tag: item.kind, ...properties }) as unknown as TableConstraint,
  );
