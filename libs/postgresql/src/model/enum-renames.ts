// A model as PostgreSQL holds it once enum types and labels are renamed (ADR 0028 Decision 4): it
// stores types and labels by OID, so every dependent follows a rename.
import { tableKey } from "@uncutsql/core";
import type { DatabaseSchema, TableIdentity } from "@uncutsql/core";

import { isUserDataType } from "./data-type.ts";
import { mapEnumLiterals } from "./enum-literals.ts";
import { ofTypeEntry, ofTypeOf } from "./typed-tables.ts";

/** The name and, for a move, the schema a type takes. */
export interface TypeTarget {
  readonly name: string;
  readonly schema?: string;
}

export interface EnumRenameMaps {
  /** `tableKey` of the before identity (with its schema) → after name, in the same schema. */
  readonly enums?: ReadonlyMap<string, string>;
  /**
   * `tableKey` of the before identity → the identity a user type of any kind takes: a rename, or a
   * move to another schema.
   */
  readonly moves?: ReadonlyMap<string, TypeTarget>;
  /** `tableKey` of the before identity (with its schema) → before label → after label. */
  readonly values?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** `value` with every user type reference renamed, and the same object where nothing changes. */
export const renameReferences = (
  value: unknown,
  enums: ReadonlyMap<string, TypeTarget>,
): unknown => {
  if (Array.isArray(value)) {
    const items = value.map((item) => renameReferences(item, enums));
    return items.some((item, at) => item !== value[at]) ? items : value;
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  // A type of the `types` list has a kind and a name too, and an identity of its own.
  if (isUserDataType(value) && !("identity" in value)) {
    const target = enums.get(tableKey(value));
    return target === undefined
      ? value
      : {
          ...value,
          name: target.name,
          ...(target.schema === undefined ? {} : { schema: target.schema }),
        };
  }
  const entries = Object.entries(value).map(
    ([key, item]) => [key, renameReferences(item, enums)] as const,
  );
  return entries.some(([key, item]) => item !== (value as Record<string, unknown>)[key])
    ? Object.fromEntries(entries)
    : value;
};

/**
 * The model with its enum declarations, its enum references (column types, casts and function
 * signatures) and the literals that resolve to enum labels renamed. All renames apply at once, so
 * names and labels can be exchanged. Function bodies are text and stay.
 */
export const renameEnums = (
  model: DatabaseSchema,
  { enums = new Map(), moves = new Map(), values = new Map() }: EnumRenameMaps,
): DatabaseSchema => {
  if (enums.size === 0 && moves.size === 0 && values.size === 0) {
    return model;
  }
  const moved = new Map<string, TypeTarget>([
    ...[...enums].map(([key, name]): [string, TypeTarget] => [key, { name }]),
    ...moves,
  ]);
  const identityOf = <T extends { readonly identity: TableIdentity; readonly name: string }>(
    item: T,
  ): { readonly identity: TableIdentity; readonly name: string } => {
    const target = moved.get(tableKey(item.identity));
    const name = target?.name ?? item.name;
    return {
      identity: {
        ...item.identity,
        name,
        ...(target?.schema === undefined ? {} : { schema: target.schema }),
      },
      name,
    };
  };
  // Literals first: they resolve through the names the model still has.
  const relabeled = mapEnumLiterals(
    model,
    (label, type) => values.get(tableKey(type))?.get(label) ?? label,
  );
  const declared = {
    ...relabeled,
    ...(relabeled.enums === undefined
      ? {}
      : {
          enums: relabeled.enums.map((item) => ({
            ...item,
            ...identityOf(item),
            values: item.values.map(
              (label) => values.get(tableKey(item.identity))?.get(label) ?? label,
            ),
          })),
        }),
    ...(relabeled.types === undefined
      ? {}
      : { types: relabeled.types.map((item) => ({ ...item, ...identityOf(item) })) }),
    ...(relabeled.domains === undefined
      ? {}
      : { domains: relabeled.domains.map((item) => ({ ...item, ...identityOf(item) })) }),
  };
  const renamed = renameReferences(declared, moved) as DatabaseSchema;
  // A typed table follows the rename of its type (PostgreSQL stores the type by OID).
  return {
    ...renamed,
    tables: renamed.tables.map((table) => {
      const of = ofTypeOf(table);
      const target = of === undefined ? undefined : moved.get(tableKey(of));
      return of === undefined || target === undefined
        ? table
        : {
            ...table,
            options: {
              ...table.options,
              ...ofTypeEntry({ name: target.name, schema: target.schema ?? of.schema }),
            },
          };
    }),
  };
};
