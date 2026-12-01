import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { Constraint, SchemaValue } from "@uncutsql/core";

import type { ColumnAttribute, TableConstraint } from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { foldKey } from "./names.ts";

/*
 * Constraints of ADR 0013 Decision 6. `PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY` and `CHECK` are table
 * constraints whatever their placement, since DuckDB's catalog does not record it (P7). A
 * column's constraints are `NotNull`, `Default` and `Generated`, in that order. Column lists,
 * referenced tables and the name parts of expressions are folded keys; constraint names are
 * absent, since DuckDB derives them.
 */

type Properties = { readonly [key: string]: SchemaValue };

const constraint = (kind: string, properties: Properties): Constraint => ({ kind, properties });

/**
 * The model value of an expression: its AST with column-reference parts and function names
 * folded, since DuckDB resolves both case-insensitively. Literals, struct keys and types are kept.
 */
export const expressionModel = (expression: Expression): SchemaValue => fold(expression);

const fold = (value: unknown): SchemaValue => {
  if (Array.isArray(value)) {
    return value.map(fold);
  }
  if (typeof value !== "object" || value === null) {
    return value as SchemaValue;
  }
  const node = value as Readonly<Record<string, unknown>>;
  const result: Record<string, SchemaValue> = {};
  for (const [key, item] of Object.entries(node)) {
    result[key] = fold(item);
  }
  if (node["_tag"] === "ColumnReference") {
    result["path"] = (node["path"] as readonly string[]).map(foldKey);
  } else if (node["_tag"] === "FunctionCall") {
    result["name"] = foldKey(node["name"] as string);
  }
  return result;
};

/** Functions that need sequences, which are not in the subset (ADR 0013 Decision 4). */
const sequenceFunctions: readonly string[] = Object.freeze(["nextval", "currval"]);

/** The sequence functions an expression model calls, in order of appearance. */
export const sequenceCalls = (value: SchemaValue): readonly string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(sequenceCalls);
  }
  if (typeof value !== "object" || value === null) {
    return [];
  }
  const node = value as Readonly<Record<string, SchemaValue>>;
  const own =
    node["_tag"] === "FunctionCall" && sequenceFunctions.includes(node["name"] as string)
      ? [node["name"] as string]
      : [];
  return [...own, ...Object.values(node).flatMap(sequenceCalls)];
};

/** The message of a `nextval`/`currval` call. */
export const sequenceMessage = (where: string, name: string): string =>
  `${where} calls ${name}(…): sequences are not in the subset`;

export const notNullModel = (): Constraint => constraint("NotNull", {});

export const defaultModel = (expression: Expression): Constraint =>
  constraint("Default", { expression: expressionModel(expression) });

export const generatedModel = (expression: Expression): Constraint =>
  constraint("Generated", { expression: expressionModel(expression), storage: "VIRTUAL" });

export const checkModel = (expression: Expression): Constraint =>
  constraint("Check", { expression: expressionModel(expression) });

export const keyModel = (kind: "PrimaryKey" | "Unique", columns: readonly string[]): Constraint =>
  constraint(kind, { columns: columns.map(foldKey) });

/** A resolved foreign key: every field is a key, and the target is in the table's schema. */
export const foreignKeyModel = (
  columns: readonly string[],
  schema: string,
  table: string,
  referencedColumns: readonly string[],
): Constraint =>
  constraint("ForeignKey", {
    columns: [...columns],
    referencedColumns: [...referencedColumns],
    schema,
    table,
  });

// From the model back to the AST.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The properties each kind holds, exactly. Anything else is refused rather than dropped. */
const columnKinds: Readonly<Record<string, readonly string[]>> = {
  Default: ["expression"],
  Generated: ["expression", "storage"],
  NotNull: [],
};

const tableKinds: Readonly<Record<string, readonly string[]>> = {
  Check: ["expression"],
  ForeignKey: ["columns", "referencedColumns", "schema", "table"],
  PrimaryKey: ["columns"],
  Unique: ["columns"],
};

/** The properties of a constraint of a known kind, holding exactly the kind's keys. */
export const checkedProperties = (
  item: unknown,
  place: "column" | "table",
): Effect.Effect<{ readonly kind: string; readonly properties: Properties }, EncodeError> => {
  const kinds = place === "column" ? columnKinds : tableKinds;
  if (
    !isRecord(item) ||
    typeof item["kind"] !== "string" ||
    !Object.hasOwn(kinds, item["kind"]) ||
    !isRecord(item["properties"])
  ) {
    return refuse(
      `Database model contains a ${place} constraint unsupported by DuckDB: ${JSON.stringify(item)}`,
    );
  }
  const kind = item["kind"];
  const properties = item["properties"] as Properties;
  const expected = kinds[kind]!;
  const own = Object.keys(properties);
  if (own.length !== expected.length || !expected.every((key) => Object.hasOwn(properties, key))) {
    return refuse(
      `${kind} constraint must have exactly the properties ${expected.length ? expected.join(", ") : "(none)"} in DuckDB: ${JSON.stringify(item)}`,
    );
  }
  if (kind === "Generated" && properties["storage"] !== "VIRTUAL") {
    return refuse("A DuckDB generated column is VIRTUAL");
  }
  return Effect.succeed({ kind, properties });
};

const stringList = (value: SchemaValue | undefined): readonly string[] | undefined =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")
    ? (value as readonly string[])
    : undefined;

// The shared model is extensible, so asserting an expression AST is confined to this adapter
// boundary. `fromDatabaseSchema` encodes, reparses and remaps every result before returning it.

/** The attributes of a column's constraints; `NotNull` is omitted on a primary-key column. */
export const columnAttributes = (
  constraints: unknown,
  primaryKey: boolean,
): Effect.Effect<readonly ColumnAttribute[], EncodeError> =>
  Effect.gen(function* () {
    if (!Array.isArray(constraints)) {
      return yield* refuse("Database model contains a column with malformed constraints");
    }
    const attributes: ColumnAttribute[] = [];
    for (const item of constraints as readonly unknown[]) {
      const { kind, properties } = yield* checkedProperties(item, "column");
      if (kind === "NotNull") {
        if (!primaryKey) {
          attributes.push({ _tag: "NotNull" });
        }
      } else if (kind === "Default") {
        attributes.push({ _tag: "Default", expression: properties["expression"] as never });
      } else {
        attributes.push({
          _tag: "Generated",
          expression: properties["expression"] as never,
          storage: "VIRTUAL",
        });
      }
    }
    return attributes;
  });

/** What a table constraint's names resolve against when written back. */
export interface ConstraintTargets {
  /** The declared name of a column of the table, by key. */
  readonly column: (key: string) => string | undefined;
  /** The schema key of the table and its declared name. */
  readonly schema: { readonly key: string; readonly name: string };
  /** The declared name of a table of the schema and of its columns, by key. */
  readonly table: (
    key: string,
  ) => { readonly column: (key: string) => string | undefined; readonly name: string } | undefined;
}

/** The AST of a table constraint model, with declared spellings and a qualified target. */
export const tableConstraintSyntax = (
  item: unknown,
  targets: ConstraintTargets,
): Effect.Effect<TableConstraint, EncodeError> =>
  Effect.gen(function* () {
    const { kind, properties } = yield* checkedProperties(item, "table");
    if (kind === "Check") {
      return { _tag: "Check", expression: properties["expression"] as never };
    }
    const names = (
      value: SchemaValue | undefined,
      column: (key: string) => string | undefined,
      owner: string,
    ) =>
      Effect.gen(function* () {
        const keys = stringList(value);
        if (keys === undefined) {
          return yield* refuse(`${kind} constraint of ${owner} has malformed column keys`);
        }
        const result: string[] = [];
        for (const key of keys) {
          const name = column(key);
          if (name === undefined) {
            return yield* refuse(`${kind} constraint refers to column ${key}, unknown in ${owner}`);
          }
          result.push(name);
        }
        return result;
      });
    const columns = yield* names(properties["columns"], targets.column, "its table");
    if (kind !== "ForeignKey") {
      return { _tag: kind as "PrimaryKey" | "Unique", columns };
    }
    const { schema, table } = properties;
    if (schema !== targets.schema.key) {
      return yield* refuse(
        `A DuckDB foreign key stays in its table's schema ${targets.schema.name}: ${JSON.stringify(item)}`,
      );
    }
    const target = typeof table === "string" ? targets.table(table) : undefined;
    if (target === undefined) {
      return yield* refuse(
        `A foreign key refers to table ${JSON.stringify(table)}, which the model does not declare in ${targets.schema.name}`,
      );
    }
    return {
      _tag: "ForeignKey",
      columns,
      referencedColumns: yield* names(properties["referencedColumns"], target.column, target.name),
      schema: targets.schema.name,
      table: target.name,
    };
  });
