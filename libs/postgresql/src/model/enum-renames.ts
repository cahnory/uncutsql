// A model as PostgreSQL holds it once enum types and labels are renamed (ADR 0028 Decision 4): it
// stores types and labels by OID, so every dependent follows a rename.
import { tableKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { isEnumDataType } from "./data-type.ts";
import { mapEnumLiterals } from "./enum-literals.ts";

export interface EnumRenameMaps {
  /** `tableKey` of the before identity (with its schema) → after name, in the same schema. */
  readonly enums?: ReadonlyMap<string, string>;
  /** `tableKey` of the before identity (with its schema) → before label → after label. */
  readonly values?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** `value` with every enum reference renamed, and the same object where nothing changes. */
const renameReferences = (value: unknown, enums: ReadonlyMap<string, string>): unknown => {
  if (Array.isArray(value)) {
    const items = value.map((item) => renameReferences(item, enums));
    return items.some((item, at) => item !== value[at]) ? items : value;
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (isEnumDataType(value)) {
    const name = enums.get(tableKey(value));
    return name === undefined ? value : { ...value, name };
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
  { enums = new Map(), values = new Map() }: EnumRenameMaps,
): DatabaseSchema => {
  if (enums.size === 0 && values.size === 0) {
    return model;
  }
  // Literals first: they resolve through the names the model still has.
  const relabeled = mapEnumLiterals(
    model,
    (label, type) => values.get(tableKey(type))?.get(label) ?? label,
  );
  const declared =
    relabeled.enums === undefined
      ? relabeled
      : {
          ...relabeled,
          enums: relabeled.enums.map((item) => {
            const key = tableKey(item.identity);
            const name = enums.get(key) ?? item.name;
            return {
              identity: { ...item.identity, name },
              name,
              values: item.values.map((label) => values.get(key)?.get(label) ?? label),
            };
          }),
        };
  return renameReferences(declared, enums) as DatabaseSchema;
};
