// `ALTER TYPE` on composite types (ADR 0057 Decisions 5.8 and 6.1): the attribute actions, applied
// in order to the structure, with `CASCADE` carrying each change to the typed tables of the type.
// The caller restores the structure when a refusal is returned, so that a statement is all or none.
import { Result } from "effect";

import { tableKey } from "@uncutsql/core";
import type {
  DatabaseColumn,
  DatabaseDomain,
  DatabaseEnum,
  DatabaseType,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type { AlterTypeAction } from "../codecs/create-type.ts";
import { alterColumn, dropColumn, renameColumn } from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import { collateEntries } from "./collations.ts";
import { columnTypeMessage, isUserDataType, toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { baseOf } from "./domains.ts";
import { relationIdentity } from "./identity.ts";
import { descendantKeys } from "./inheritance.ts";
import { partitionKeys } from "./partitions.ts";
import { rangeOfMultirange, subtypeKey } from "./range-types.ts";
import type { TypeStructure } from "./type-changes.ts";
import { ofTypeOf } from "./typed-tables.ts";
import { attributeOf, attributesKey, attributesOf, ownerKey } from "./types.ts";

/** What replay knows to check a collation of an attribute. */
export interface AttributeScope {
  readonly collateProblem: (
    reference: { readonly collation?: string; readonly collationSchema?: string },
    type: DataType | null,
  ) => { readonly code: string; readonly message: string } | undefined;
}

export { ownerKey };

/**
 * Whether a column of `value`'s type holds a value of the type `key`: the type itself, an array of
 * it, a composite type with an attribute that does, or a range of it (`find_composite_type_dependencies`).
 * With `domains`, a domain over a type that does holds it too.
 */
export const typeContains = (
  types: ReadonlyMap<string, DatabaseType>,
  value: unknown,
  key: string,
  seen: Set<string> = new Set(),
  domains?: ReadonlyMap<string, DatabaseDomain>,
): boolean => {
  if (!isRecord(value) || !isUserDataType(value)) {
    return false;
  }
  const own = tableKey(relationIdentity(value.schema, value.name));
  if (own === key) {
    return true;
  }
  if (seen.has(own)) {
    return false;
  }
  seen.add(own);
  const domain = domains?.get(own);
  if (domain) {
    return typeContains(types, baseOf(domain), key, seen, domains);
  }
  const type = types.get(own) ?? rangeOfMultirange(types.values(), own);
  if (type?.kind === "composite") {
    return attributesOf(type).some((attribute) =>
      typeContains(types, attribute.type, key, seen, domains),
    );
  }
  return type?.kind === "range"
    ? typeContains(types, type.definition[subtypeKey], key, seen, domains)
    : false;
};

/**
 * The composite types whose values a column of `value`'s type holds: the type itself, an array of
 * it, and the composite types of its attributes and of a range's subtype, by key.
 */
export const heldComposites = (
  types: ReadonlyMap<string, DatabaseType>,
  value: unknown,
  seen: Map<string, DatabaseType> = new Map(),
): ReadonlyMap<string, DatabaseType> => {
  if (!isRecord(value) || !isUserDataType(value)) {
    return seen;
  }
  const own = tableKey(relationIdentity(value.schema, value.name));
  if (seen.has(own)) {
    return seen;
  }
  const type = types.get(own) ?? rangeOfMultirange(types.values(), own);
  if (type?.kind === "composite") {
    seen.set(own, type);
    for (const attribute of attributesOf(type)) {
      heldComposites(types, attribute.type, seen);
    }
  } else if (type?.kind === "range") {
    seen.set(own, type);
    heldComposites(types, type.definition[subtypeKey], seen);
  }
  return seen;
};

/** The columns, as `table.column`, that hold a value of the type `key`, in the structure as it is. */
export const columnsHolding = (
  state: TypeStructure,
  key: string,
): readonly { readonly column: DatabaseColumn; readonly table: TableIdentity }[] =>
  [...state.relations.values()].flatMap((table) =>
    table.columns
      .filter((column) => typeContains(state.types, column.dataType, key))
      .map((column) => ({ column, table: table.identity })),
  );

/** The typed tables of the type `identity`, with their partitions and inheritance children. */
export const typedTablesOf = (
  state: TypeStructure,
  identity: TableIdentity,
): { readonly all: readonly string[]; readonly roots: readonly string[] } => {
  const roots = [...state.relations]
    .filter(([, table]) => {
      const of = ofTypeOf(table);
      return of !== undefined && of.name === identity.name && of.schema === identity.schema;
    })
    .map(([key]) => key);
  const all = [
    ...new Set(
      roots.flatMap((key) => [
        key,
        ...partitionKeys(state.relations, key),
        ...descendantKeys(state.relations, key),
      ]),
    ),
  ];
  return { all, roots };
};

const refusal = (code: string, reason: string, column?: string): Refusal => ({
  code,
  reason,
  ...(column === undefined ? {} : { column }),
});

/**
 * The attribute actions of `ALTER TYPE … action [, …]` on the composite type `identity`, as
 * PostgreSQL runs them: every action is prepared first (a typed table without `CASCADE`, a column
 * that uses the type under a retype), then they apply in order. The structure may be half changed
 * when a refusal is returned.
 */
export const alterAttributes = (
  state: TypeStructure,
  identity: TableIdentity,
  actions: readonly AlterTypeAction[],
  scope: AttributeScope,
): Refusal | undefined => {
  const key = tableKey(identity);
  const { name } = identity;
  const typed = typedTablesOf(state, identity);
  for (const action of actions) {
    if (action._tag === "AlterAttribute") {
      const holder = columnsHolding(state, key)[0];
      if (holder !== undefined) {
        return refusal(
          "IncompatibleChange",
          `cannot alter type "${name}" because column "${holder.table.name}.${holder.column.name}" uses it`,
        );
      }
    }
    if (typed.roots.length > 0 && action.cascade !== true) {
      return refusal(
        "DependentObject",
        `cannot alter type "${name}" because it is the type of a typed table`,
      );
    }
  }
  let attributes = [...attributesOf(state.types.get(key)!)];
  const missing = (attribute: string) =>
    refusal(
      "UndeclaredColumn",
      `column "${attribute}" of relation "${name}" does not exist`,
      attribute,
    );
  /** The type of an attribute and its collation, or why PostgreSQL refuses them. */
  const typeOf = (
    attribute: string,
    written: Parameters<typeof toDataType>[0],
    reference: { readonly collation?: string; readonly collationSchema?: string },
  ): DataType | Refusal => {
    const type = toDataType(written);
    if (Result.isFailure(type)) {
      return refusal("InvalidDataType", columnTypeMessage(attribute, type.failure), attribute);
    }
    if (typeContains(state.types, type.success, key)) {
      return refusal(
        "InvalidDataType",
        `composite type ${name} cannot be made a member of itself`,
        attribute,
      );
    }
    const problem = scope.collateProblem(reference, type.success);
    return problem === undefined ? type.success : refusal(problem.code, problem.message, attribute);
  };
  for (const action of actions) {
    switch (action._tag) {
      case "AddAttribute": {
        const { attribute } = action;
        const type = typeOf(attribute.name, attribute.type, attribute);
        if ("reason" in type) {
          return type;
        }
        if (attributes.some((item) => item.name === attribute.name)) {
          return refusal(
            "DuplicateColumn",
            `column "${attribute.name}" of relation "${name}" already exists`,
            attribute.name,
          );
        }
        const added = attributeOf(attribute.name, type, attribute);
        attributes.push(added);
        for (const table of typed.all) {
          const found = state.relations.get(table)!;
          state.relations.set(table, {
            ...found,
            columns: [
              ...found.columns,
              {
                constraints: collateEntries(added.collation === undefined ? undefined : added),
                dataType: added.type as unknown as SchemaValue,
                key: added.name,
                name: added.name,
              },
            ],
          });
        }
        break;
      }
      case "DropAttribute": {
        if (!attributes.some((item) => item.name === action.attribute)) {
          if (action.ifExists === true) {
            break;
          }
          return missing(action.attribute);
        }
        attributes = attributes.filter((item) => item.name !== action.attribute);
        for (const table of typed.all) {
          const refused = dropColumn(state, table, action.attribute, false, true);
          if (refused !== undefined) {
            return refused;
          }
        }
        break;
      }
      case "AlterAttribute": {
        const at = attributes.findIndex((item) => item.name === action.attribute);
        if (at < 0) {
          return missing(action.attribute);
        }
        const type = typeOf(action.attribute, action.type, action);
        if ("reason" in type) {
          return type;
        }
        const retyped = attributeOf(action.attribute, type, action);
        attributes = attributes.map((item, index) => (index === at ? retyped : item));
        for (const table of typed.all) {
          const refused = alterColumn(state, table, action.attribute, {
            _tag: "AlterColumnType",
            dataType: type,
            ...(retyped.collation === undefined ? {} : { collation: retyped.collation }),
            ...(retyped.collationSchema === undefined
              ? {}
              : { collationSchema: retyped.collationSchema }),
          });
          if (refused !== undefined) {
            return refused;
          }
        }
        break;
      }
    }
  }
  const found = state.types.get(key)!;
  state.types.set(key, {
    ...found,
    definition: { ...found.definition, [attributesKey]: attributes as unknown as SchemaValue },
  });
  return undefined;
};

/**
 * `ALTER TYPE … RENAME ATTRIBUTE`, which a typed table of the type follows with `CASCADE` and
 * refuses without it (`renameatt`).
 */
export const renameAttribute = (
  state: TypeStructure,
  identity: TableIdentity,
  from: string,
  to: string,
  cascade: boolean,
): Refusal | undefined => {
  const key = tableKey(identity);
  const type = state.types.get(key)!;
  const typed = typedTablesOf(state, identity);
  if (typed.roots.length > 0 && !cascade) {
    return refusal(
      "DependentObject",
      `cannot alter type "${identity.name}" because it is the type of a typed table`,
    );
  }
  const attributes = attributesOf(type);
  if (!attributes.some((item) => item.name === from)) {
    return refusal("UndeclaredColumn", `column "${from}" does not exist`, from);
  }
  if (attributes.some((item) => item.name === to)) {
    return refusal(
      "DuplicateColumn",
      `column "${to}" of relation "${identity.name}" already exists`,
      to,
    );
  }
  for (const table of typed.all) {
    const refused = renameColumn(state, table, from, to);
    if (refused !== undefined) {
      return refused;
    }
  }
  state.types.set(key, {
    ...type,
    definition: {
      ...type.definition,
      [attributesKey]: attributes.map((item) =>
        item.name === from ? { ...item, name: to } : item,
      ) as unknown as SchemaValue,
    },
  });
  return undefined;
};

/** The type with `role` recorded as its owner: an owner word is the running role, which is no property. */
export const ownedType = (type: DatabaseType, role: string): DatabaseType => {
  const { [ownerKey]: _owner, ...rest } = type.definition;
  return { ...type, definition: isOwnerWord(role) ? rest : { ...rest, [ownerKey]: role } };
};

/** The enum with `role` recorded as its owner, in `options` like a type's `definition`. */
export const ownedEnum = (item: DatabaseEnum, role: string): DatabaseEnum => {
  const { [ownerKey]: _owner, ...rest } = item.options ?? {};
  const options = isOwnerWord(role) ? rest : { ...rest, [ownerKey]: role };
  const { options: _options, ...bare } = item;
  return Object.keys(options).length === 0 ? bare : { ...bare, options };
};
