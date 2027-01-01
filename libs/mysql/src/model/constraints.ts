import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { Constraint, DatabaseIndex, SchemaValue } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type {
  CheckElement,
  ColumnAttribute,
  ForeignKeyElement,
  IndexElement,
  IndexType,
  IndexUsing,
  KeyPart,
  PrimaryKeyElement,
  ReferentialAction,
  UniqueElement,
} from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { foldKey } from "./names.ts";
import { usingOption } from "./profile.ts";

/*
 * Constraints and keys of ADR 0009 Decision 4. A column's constraints are `kind` and semantic
 * `properties`, in a fixed order whatever the attribute order: `Generated`, `NotNull`, `Default`,
 * `OnUpdate`, `AutoIncrement`, then its `Check`s. A table's constraints are its `PrimaryKey`,
 * then its `ForeignKey`s and `Check`s in order. Every other key (`UNIQUE`, `INDEX`, `KEY`) is a
 * `DatabaseIndex` keyed by its folded name. Expressions are their AST values, which hold no
 * source positions. Column references fold ASCII letters, as column keys do. A declared
 * constraint name keeps its spelling; an undeclared one is absent.
 */

type Properties = { [key: string]: SchemaValue };

const value = (item: unknown): SchemaValue => item as SchemaValue;

const constraint = (kind: string, properties: Properties): Constraint => ({ kind, properties });

const named = (item: { readonly constraint?: string }): Properties =>
  item.constraint === undefined ? {} : { name: item.constraint };

/** The column attributes the model keeps on a column, in model order. */
const columnOrder = ["Generated", "NotNull", "Default", "OnUpdate", "AutoIncrement", "Check"];

/**
 * The column constraint of an attribute, or `undefined` for the attributes the table holds
 * (`PRIMARY KEY`, `UNIQUE`) and for `NULL`, which is the default.
 */
export const columnAttributeModel = (attribute: ColumnAttribute): Constraint | undefined => {
  switch (attribute._tag) {
    case "Generated":
      return constraint("Generated", {
        expression: value(attribute.expression),
        storage: attribute.storage,
      });
    case "NotNull":
    case "AutoIncrement":
      return constraint(attribute._tag, {});
    case "Default":
      return constraint(
        "Default",
        "literal" in attribute
          ? { literal: value(attribute.literal) }
          : "now" in attribute
            ? { now: attribute.now }
            : { expression: value(attribute.expression) },
      );
    case "OnUpdate":
      return constraint("OnUpdate", { now: attribute.now });
    case "Check":
      return constraint("Check", { ...named(attribute), expression: value(attribute.expression) });
    case "Null":
    case "PrimaryKey":
    case "Unique":
      return undefined;
  }
};

/** Sorts column constraints into model order; checks keep their relative order. */
export const sortColumnConstraints = (items: readonly Constraint[]): readonly Constraint[] =>
  items.toSorted((a, b) => columnOrder.indexOf(a.kind) - columnOrder.indexOf(b.kind));

/** The model of a key part: `{ column, length?, order? }` or `{ expression, order? }`. */
const keyPartModel = (part: KeyPart): SchemaValue => {
  const order = part.order === "DESC" ? { order: "DESC" } : {};
  return "column" in part
    ? {
        column: foldKey(part.column),
        ...(part.length === undefined ? {} : { length: part.length }),
        ...order,
      }
    : { expression: value(part.expression), ...order };
};

/** The model of `PRIMARY KEY`. Its `CONSTRAINT` name is not modeled: MySQL names it PRIMARY. */
export const primaryKeyModel = (parts: readonly KeyPart[]): Constraint =>
  constraint("PrimaryKey", { parts: parts.map(keyPartModel) });

/** The model of a table `CHECK`. */
export const checkModel = (item: CheckElement): Constraint =>
  constraint("Check", { ...named(item), expression: value(item.expression) });

/** The referenced table's database: its qualifier, else the child table's own database. */
export const foreignKeyTargetDatabase = (
  item: ForeignKeyElement,
  database: string | undefined,
): string | undefined => item.referencedDatabase ?? database;

/**
 * The model of a `FOREIGN KEY`. `database` is the referenced table's database: the qualifier, or
 * else the child table's own database, as MySQL resolves it; absent for the connection's
 * database. Referential actions keep their spelling, since the server reports them as written.
 */
export const foreignKeyModel = (
  item: ForeignKeyElement,
  database: string | undefined,
): Constraint => {
  const target = foreignKeyTargetDatabase(item, database);
  return constraint("ForeignKey", {
    ...named(item),
    ...(item.name === undefined ? {} : { index: item.name }),
    columns: item.columns.map(foldKey),
    ...(target === undefined ? {} : { database: target }),
    referencedColumns: item.referencedColumns.map(foldKey),
    table: item.referencedTable,
    ...(item.onDelete === undefined ? {} : { onDelete: item.onDelete }),
    ...(item.onUpdate === undefined ? {} : { onUpdate: item.onUpdate }),
  });
};

/**
 * The model of an index with its resolved name. A written type other than `BTREE` is
 * `mysql:using` (ADR 0021 Decisions 1 and 2); `BTREE`, the default, has no model value.
 */
export const indexModel = (
  name: string,
  unique: boolean,
  parts: readonly KeyPart[],
  using?: IndexUsing,
): DatabaseIndex => ({
  key: foldKey(name),
  name,
  ...(using === undefined || using.type === "BTREE"
    ? {}
    : { options: { [usingOption]: using.type } }),
  terms: parts.map(keyPartModel),
  unique,
  where: null,
});

/** The column keys a key part list starts with and refers to. */
export const keyPartColumns = (parts: readonly SchemaValue[]): readonly string[] =>
  parts.flatMap((part) =>
    part !== null && typeof part === "object" && !Array.isArray(part) && "column" in part
      ? [String(part["column"])]
      : [],
  );

/** The folded column names an expression reads. */
export const expressionColumns = (value: unknown): ReadonlySet<string> => {
  const columns = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (typeof node === "object" && node !== null) {
      const item = node as Readonly<Record<string, unknown>>;
      if (item["_tag"] === "ColumnReference" && typeof item["column"] === "string") {
        columns.add(foldKey(item["column"]));
      }
      Object.values(item).forEach(visit);
    }
  };
  visit(value);
  return columns;
};

// From the model back to the AST. The shared model is extensible, so asserting an AST is
// confined to this boundary: `fromDatabaseSchema` encodes, reparses and remaps every result.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isNow = (item: unknown): item is number =>
  typeof item === "number" && Number.isSafeInteger(item) && item >= 0 && item <= 6;

const actions: readonly unknown[] = ["CASCADE", "NO ACTION", "RESTRICT", "SET NULL"];

const isNames = (item: unknown): item is readonly string[] =>
  Array.isArray(item) && item.length > 0 && item.every((name) => typeof name === "string");

/** Whether an object has only the listed keys. */
const only = (item: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean =>
  Object.keys(item).every((key) => keys.includes(key));

const optionalName = (properties: Readonly<Record<string, unknown>>): boolean =>
  properties["name"] === undefined || typeof properties["name"] === "string";

/** The column attribute of a column constraint model. */
export const columnAttributeSyntax = (
  column: string,
  item: Constraint,
): Effect.Effect<ColumnAttribute, EncodeError> => {
  const properties = isRecord(item) && isRecord(item.properties) ? item.properties : undefined;
  const invalid = () =>
    refuse(
      `Column ${column} has a ${isRecord(item) ? String(item.kind) : "malformed"} constraint unsupported by the subset`,
    );
  if (properties === undefined) {
    return invalid();
  }
  switch (item.kind) {
    case "Generated":
      return only(properties, ["expression", "storage"]) &&
        isRecord(properties["expression"]) &&
        (properties["storage"] === "STORED" || properties["storage"] === "VIRTUAL")
        ? Effect.succeed({
            _tag: "Generated",
            expression: properties["expression"] as unknown as Expression,
            storage: properties["storage"],
          })
        : invalid();
    case "NotNull":
    case "AutoIncrement":
      return Object.keys(properties).length === 0 ? Effect.succeed({ _tag: item.kind }) : invalid();
    case "Default": {
      const keys = Object.keys(properties);
      if (keys.length !== 1) {
        return invalid();
      }
      if (isRecord(properties["literal"])) {
        return Effect.succeed({ _tag: "Default", literal: properties["literal"] as never });
      }
      if (isNow(properties["now"])) {
        return Effect.succeed({ _tag: "Default", now: properties["now"] });
      }
      return isRecord(properties["expression"])
        ? Effect.succeed({
            _tag: "Default",
            expression: properties["expression"] as unknown as Expression,
          })
        : invalid();
    }
    case "OnUpdate":
      return only(properties, ["now"]) && isNow(properties["now"])
        ? Effect.succeed({ _tag: "OnUpdate", now: properties["now"] })
        : invalid();
    case "Check":
      return only(properties, ["name", "expression"]) &&
        optionalName(properties) &&
        isRecord(properties["expression"])
        ? Effect.succeed({
            _tag: "Check",
            ...(properties["name"] === undefined
              ? {}
              : { constraint: properties["name"] as string }),
            expression: properties["expression"] as unknown as Expression,
          })
        : invalid();
    default:
      return invalid();
  }
};

/** The AST of a key part model. */
const keyPartSyntax = (label: string, part: SchemaValue): Effect.Effect<KeyPart, EncodeError> => {
  if (
    !isRecord(part) ||
    (part["order"] !== undefined && part["order"] !== "DESC") ||
    !(
      (typeof part["column"] === "string" &&
        only(part, ["column", "length", "order"]) &&
        (part["length"] === undefined ||
          (typeof part["length"] === "number" &&
            Number.isSafeInteger(part["length"]) &&
            part["length"] > 0))) ||
      (isRecord(part["expression"]) && only(part, ["expression", "order"]))
    )
  ) {
    return refuse(`${label} has a key part unsupported by the subset`);
  }
  const order = part["order"] === "DESC" ? { order: "DESC" as const } : {};
  return Effect.succeed(
    typeof part["column"] === "string"
      ? {
          column: part["column"],
          ...(part["length"] === undefined ? {} : { length: part["length"] as number }),
          ...order,
        }
      : { expression: part["expression"] as unknown as Expression, ...order },
  );
};

/** The table element of a table constraint model. */
export const tableConstraintSyntax = (
  table: string,
  item: Constraint,
): Effect.Effect<CheckElement | ForeignKeyElement | PrimaryKeyElement, EncodeError> =>
  Effect.gen(function* () {
    const properties = isRecord(item) && isRecord(item.properties) ? item.properties : undefined;
    const invalid = () =>
      refuse(
        `Table ${table} has a ${isRecord(item) ? String(item.kind) : "malformed"} constraint unsupported by the subset`,
      );
    if (properties === undefined) {
      return yield* invalid();
    }
    switch (item.kind) {
      case "PrimaryKey": {
        if (!only(properties, ["parts"]) || !Array.isArray(properties["parts"])) {
          return yield* invalid();
        }
        const keyParts = yield* Effect.forEach(properties["parts"] as SchemaValue[], (part) =>
          keyPartSyntax(`The primary key of ${table}`, part),
        );
        return { _tag: "PrimaryKey" as const, keyParts };
      }
      case "Check":
        if (
          !only(properties, ["name", "expression"]) ||
          !optionalName(properties) ||
          !isRecord(properties["expression"])
        ) {
          return yield* invalid();
        }
        return {
          _tag: "Check" as const,
          ...(properties["name"] === undefined ? {} : { constraint: properties["name"] as string }),
          expression: properties["expression"] as unknown as Expression,
        };
      case "ForeignKey": {
        const keys = ["name", "index", "columns", "database", "table", "referencedColumns"];
        if (
          !only(properties, [...keys, "onDelete", "onUpdate"]) ||
          !optionalName(properties) ||
          (properties["index"] !== undefined && typeof properties["index"] !== "string") ||
          (properties["database"] !== undefined && typeof properties["database"] !== "string") ||
          typeof properties["table"] !== "string" ||
          !isNames(properties["columns"]) ||
          !isNames(properties["referencedColumns"]) ||
          (properties["onDelete"] !== undefined && !actions.includes(properties["onDelete"])) ||
          (properties["onUpdate"] !== undefined && !actions.includes(properties["onUpdate"]))
        ) {
          return yield* invalid();
        }
        return {
          _tag: "ForeignKey" as const,
          ...(properties["name"] === undefined ? {} : { constraint: properties["name"] as string }),
          ...(properties["index"] === undefined ? {} : { name: properties["index"] as string }),
          columns: [...properties["columns"]],
          ...(properties["onDelete"] === undefined
            ? {}
            : { onDelete: properties["onDelete"] as ReferentialAction }),
          ...(properties["onUpdate"] === undefined
            ? {}
            : { onUpdate: properties["onUpdate"] as ReferentialAction }),
          referencedColumns: [...properties["referencedColumns"]],
          ...(properties["database"] === undefined
            ? {}
            : { referencedDatabase: properties["database"] as string }),
          referencedTable: properties["table"],
        };
      }
      default:
        return yield* invalid();
    }
  });

/**
 * The `UNIQUE KEY name (…)` or `INDEX name (…)` element of an index model. `mysql:using` is
 * written as `USING type` after the key parts when `indexTypes` (the profile's) holds its value;
 * every other option is refused by name.
 */
export const indexSyntax = (
  table: string,
  index: DatabaseIndex,
  indexTypes: readonly IndexType[] = [],
): Effect.Effect<IndexElement | UniqueElement, EncodeError> =>
  Effect.gen(function* () {
    const label = `Index ${String(isRecord(index) ? index.name : index)} of ${table}`;
    const options: unknown = isRecord(index) ? index.options : undefined;
    let using: IndexUsing | undefined;
    if (options !== undefined) {
      if (!isRecord(options)) {
        return yield* refuse(`${label} has malformed options`);
      }
      for (const option of Object.keys(options).sort(compareCodePoints)) {
        if (option === usingOption && indexTypes.length > 0) {
          const type = options[option];
          if (!indexTypes.includes(type as IndexType)) {
            return yield* refuse(
              `${label} has ${usingOption} ${JSON.stringify(type)}, which the subset cannot write: it writes ${indexTypes.join(", ")}`,
            );
          }
          using = { position: "after", type: type as IndexType };
          continue;
        }
        // Invariant 2: an option this subset cannot write is refused, never dropped.
        return yield* refuse(`${label} has option ${option}, which the subset cannot write`);
      }
    }
    if (
      !isRecord(index) ||
      typeof index.name !== "string" ||
      index.key !== foldKey(index.name) ||
      typeof index.unique !== "boolean" ||
      index.where !== null ||
      !Array.isArray(index.terms) ||
      !only(index, ["key", "name", "options", "terms", "unique", "where"])
    ) {
      return yield* refuse(
        `${label} is unsupported by the subset: it needs a key equal to its folded name, a unique flag, key parts and a null where`,
      );
    }
    const keyParts = yield* Effect.forEach(index.terms, (part) => keyPartSyntax(label, part));
    const typed = using === undefined ? {} : { using };
    return index.unique
      ? { _tag: "Unique" as const, keyParts, name: index.name, ...typed }
      : { _tag: "Index" as const, keyParts, name: index.name, ...typed };
  });
