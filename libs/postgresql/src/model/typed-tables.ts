// Typed tables (ADR 0057 Decision 5.8): `CREATE TABLE … OF type` and `ALTER TABLE … OF | NOT OF`.
// A typed table has the attributes of its composite type as columns, in order, with the defaults
// and constraints its own `column WITH OPTIONS` elements add; the model records its type in the
// `postgresql:ofType` option.
import type { DatabaseTable, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { ColumnDefinition, CreateTable, TableElement } from "../codecs/create-table/types.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { collationLabel } from "./collations.ts";
import { collateKind } from "./constraints.ts";
import { inheritsOption, ofTypeOption } from "./table-options.ts";
import type { TypeAttribute } from "./types.ts";

/** A reason PostgreSQL refuses a typed table; `code` is the diagnostic code. */
export interface TypedProblem {
  readonly code: string;
  readonly column?: string;
  readonly message: string;
}

/** The composite type of a typed table, or none when `table` is not one. */
export const ofTypeOf = (
  table: Pick<DatabaseTable, "options"> | undefined,
): { readonly name: string; readonly schema: string } | undefined => {
  const value = table?.options?.[ofTypeOption];
  return isRecord(value) && typeof value["name"] === "string" && typeof value["schema"] === "string"
    ? { name: value["name"], schema: value["schema"] }
    : undefined;
};

/** The `postgresql:ofType` entry of an option map for the type `identity`. */
export const ofTypeEntry = (identity: {
  readonly name: string;
  readonly schema?: string;
}): Readonly<Record<string, SchemaValue>> => ({
  [ofTypeOption]: { name: identity.name, schema: identity.schema! },
});

/**
 * `statement`, a typed table, as an ordinary table whose columns are the `attributes` in order: the
 * `column WITH OPTIONS` elements give each its own constraints, and the other elements follow. A
 * column the type lacks, or one written twice, is a problem (PostgreSQL's 42703 and 42701).
 */
export const typedDefinition = (
  statement: CreateTable,
  label: string,
  attributes: readonly TypeAttribute[],
): { readonly problems: readonly TypedProblem[]; readonly statement: CreateTable } => {
  const problems: TypedProblem[] = [];
  const options = new Map<string, readonly ColumnDefinition["constraints"][number][]>();
  const others: TableElement[] = [];
  for (const element of statement.elements) {
    if (element._tag !== "ColumnOptions") {
      others.push(element);
    } else if (!attributes.some((attribute) => attribute.name === element.name)) {
      problems.push({
        code: "UndeclaredColumn",
        column: element.name,
        message: `${label}: column "${element.name}" does not exist`,
      });
    } else if (options.has(element.name)) {
      problems.push({
        code: "DuplicateColumn",
        column: element.name,
        message: `${label}: column "${element.name}" specified more than once`,
      });
    } else {
      options.set(element.name, element.constraints);
    }
  }
  const { ofType: _of, ...rest } = statement;
  const columns = attributes.map((attribute): ColumnDefinition => ({
    _tag: "ColumnDefinition",
    ...(attribute.collation === undefined ? {} : { collation: attribute.collation }),
    ...(attribute.collationSchema === undefined
      ? {}
      : { collationSchema: attribute.collationSchema }),
    constraints: options.get(attribute.name) ?? [],
    name: attribute.name,
    type: attribute.type as unknown as TypeName,
  }));
  return { problems, statement: { ...rest, elements: [...columns, ...others] } };
};

/** The collation a column model names, none at the default one. */
const collationOf = (column: DatabaseTable["columns"][number]): string | undefined => {
  const entry = column.constraints.find((item) => item.kind === collateKind);
  const name = entry?.properties["collation"];
  const schema = entry?.properties["collationSchema"];
  return typeof name === "string" && (name !== "default" || schema !== undefined)
    ? collationLabel(typeof schema === "string" ? schema : undefined, name)
    : undefined;
};

/**
 * What PostgreSQL refuses in `ALTER TABLE table OF type` (`ATExecAddOf`): an inheritance parent,
 * then the first attribute the table lacks, names differently or types differently, then an extra
 * column. All are 42804 or 42809 and none changes the table.
 */
export const ofProblem = (
  table: DatabaseTable,
  tableName: string,
  attributes: readonly TypeAttribute[],
): TypedProblem | undefined => {
  if (table.options?.[inheritsOption] !== undefined) {
    return { code: "IncompatibleChange", message: "typed tables cannot inherit" };
  }
  for (const [at, attribute] of attributes.entries()) {
    const column = table.columns[at];
    if (column === undefined) {
      return {
        code: "IncompatibleChange",
        message: `table is missing column "${attribute.name}"`,
      };
    }
    if (column.name !== attribute.name) {
      return {
        code: "IncompatibleChange",
        column: column.name,
        message: `table has column "${column.name}" where type requires "${attribute.name}"`,
      };
    }
    if (
      JSON.stringify(column.dataType) !== JSON.stringify(attribute.type) ||
      collationOf(column) !==
        (attribute.collation === undefined
          ? undefined
          : collationLabel(attribute.collationSchema, attribute.collation))
    ) {
      return {
        code: "IncompatibleChange",
        column: column.name,
        message: `table "${tableName}" has different type for column "${attribute.name}"`,
      };
    }
  }
  const extra = table.columns[attributes.length];
  return extra === undefined
    ? undefined
    : {
        code: "IncompatibleChange",
        column: extra.name,
        message: `table has extra column "${extra.name}"`,
      };
};
