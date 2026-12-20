import { operatorFamilyKey, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseIndex,
  DatabaseOperatorFamily,
  DatabaseSchema,
  DatabaseTable,
  DatabaseType,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Expression } from "../codecs/expression/types.ts";
import type { Structure } from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import type { DataType } from "./data-type.ts";
import { defaultNamespace } from "./identity.ts";
import { methodOption, termColumn } from "./indexes.ts";
import { declaredDefaultClass, findDeclaredClass, isOperatorClassOf } from "./operator-classes.ts";
import type { ClassScope } from "./operator-classes.ts";
import { removeClass } from "./operator-family-members.ts";
import { opclassKey, opclassSchemaKey, subtypeKey } from "./range-types.ts";
import { partitionByOption } from "./table-options.ts";
import type { TypeStructure } from "./type-changes.ts";
import { viewIndexes } from "./view-indexes.ts";

/**
 * The drops a cascade runs, given by `database.ts` at load: `alterations.ts` and `type-changes.ts`
 * call this module, so it cannot import them.
 */
export interface ClassOps {
  readonly dropConstraint: (
    state: Structure,
    key: string,
    name: string,
    ifExists: boolean,
    cascade: boolean,
  ) => Refusal | undefined;
  readonly dropIndexes: (
    state: Structure,
    identities: readonly TableIdentity[],
    ifExists: boolean,
    cascade: boolean,
  ) => Refusal | undefined;
  readonly dropTables: (
    state: Structure,
    keys: readonly string[],
    cascade: boolean,
  ) => Refusal | undefined;
  readonly dropTypes: (
    state: TypeStructure,
    identities: readonly TableIdentity[],
    cascade: boolean,
  ) => Refusal | undefined;
  readonly setIndexes: (state: Structure, table: string, next: readonly DatabaseIndex[]) => void;
}

let registered: ClassOps | undefined;

export const registerClassOps = (value: ClassOps): void => {
  registered = value;
};

const ops = (): ClassOps => registered!;

/*
 * What uses an operator class (ADR 0073 Decision 4.3): an index, an exclusion constraint, a
 * partition key and a range type depend on the classes they name or default to, whether or not the
 * model writes the class. `DROP OPERATOR CLASS | FAMILY` refuses them, or with `CASCADE` drops them;
 * `RENAME` and `SET SCHEMA` rewrite the terms that name the class.
 */

/** A declared class: its access method, schema and name. */
export interface ClassRef {
  readonly method: string;
  readonly name: string;
  readonly schema: string;
}

/** The classes of the families `families`. */
export const classRefs = (families: Iterable<DatabaseOperatorFamily>): readonly ClassRef[] =>
  [...families].flatMap((family) =>
    (family.classes ?? []).map((item) => ({
      method: family.method,
      name: item.identity.name,
      schema: item.identity.schema!,
    })),
  );

const sameRef = (a: ClassRef, b: ClassRef): boolean =>
  a.method === b.method && a.name === b.name && a.schema === b.schema;

/** The classes in `before` and not in `after`, and those in `after` and not in `before`. */
export const classChanges = (
  before: Iterable<DatabaseOperatorFamily>,
  after: Iterable<DatabaseOperatorFamily>,
): { readonly added: readonly ClassRef[]; readonly removed: readonly ClassRef[] } => {
  const [was, is] = [classRefs(before), classRefs(after)];
  return {
    added: is.filter((item) => !was.some((other) => sameRef(item, other))),
    removed: was.filter((item) => !is.some((other) => sameRef(item, other))),
  };
};

/** What the uses of a class are read from: a replay state, or a model (`modelClassUses`). */
type ClassState = Pick<Structure, "indexes" | "operatorFamilies" | "relations"> & {
  readonly types?: ReadonlyMap<string, DatabaseType>;
  readonly views: ReadonlyMap<string, { readonly identity: TableIdentity }>;
};

/** The scope of the declared classes of a replay state. */
const scopeOf = (state: ClassState): ClassScope => ({ families: state.operatorFamilies });

/**
 * The class a term or a type names for `method`: the written one, or the default of the column's
 * type. `type` is `undefined` where the model does not know it.
 */
const resolved = (
  scope: ClassScope,
  method: string,
  written: SchemaValue,
  type: DataType | undefined,
): ClassRef | undefined => {
  if (!isRecord(written)) {
    return undefined;
  }
  const name = written["opclass"];
  const schema = written["opclassSchema"];
  const found =
    typeof name === "string"
      ? schema === undefined && isOperatorClassOf(method, name)
        ? undefined
        : findDeclaredClass(scope, method, {
            name,
            ...(typeof schema === "string" ? { schema } : {}),
          })
      : type === undefined
        ? undefined
        : declaredDefaultClass(scope, method, type);
  return found === undefined
    ? undefined
    : { method, name: found.identity.name, schema: found.identity.schema! };
};

const columnType = (table: DatabaseTable | undefined, term: SchemaValue): DataType | undefined => {
  if (table === undefined || !isRecord(term) || !isRecord(term["expression"])) {
    return undefined;
  }
  const column = termColumn(term["expression"] as unknown as Expression);
  const type = table.columns.find((item) => item.name === column)?.dataType as unknown as
    | DataType
    | "untyped"
    | undefined;
  return type === "untyped" ? undefined : type;
};

const termsOf = (value: SchemaValue | undefined): readonly SchemaValue[] =>
  Array.isArray(value) ? (value as readonly SchemaValue[]) : [];

/** The method of the access-method option of an index. */
const indexMethod = (index: DatabaseIndex): string =>
  String(index.options?.[methodOption] ?? "btree");

/** The `PARTITION BY` key of a table, with the method its classes belong to. */
const partitionKey = (
  table: DatabaseTable,
): { readonly key: readonly SchemaValue[]; readonly method: string } | undefined => {
  const value = table.options?.[partitionByOption];
  return isRecord(value) && Array.isArray(value["key"])
    ? {
        key: value["key"] as readonly SchemaValue[],
        method: value["strategy"] === "hash" ? "hash" : "btree",
      }
    : undefined;
};

/** The subtype and the written class of a range type's definition. */
const rangeClass = (
  scope: ClassScope,
  definition: { readonly [key: string]: SchemaValue },
): ClassRef | undefined => {
  const subtype = definition[subtypeKey];
  return resolved(
    scope,
    "btree",
    {
      ...(definition[opclassKey] === undefined ? {} : { opclass: definition[opclassKey] }),
      ...(definition[opclassSchemaKey] === undefined
        ? {}
        : { opclassSchema: definition[opclassSchemaKey] }),
    },
    isRecord(subtype) ? (subtype as unknown as DataType) : undefined,
  );
};

/** The objects that use a class of `targets`, each with the target it uses. */
export interface ClassUses {
  readonly constraints: readonly {
    readonly class: ClassRef;
    readonly key: string;
    readonly name: string;
  }[];
  readonly indexes: readonly (TableIdentity & { readonly class: ClassRef })[];
  readonly tables: readonly (TableIdentity & { readonly class: ClassRef })[];
  readonly types: readonly (TableIdentity & { readonly class: ClassRef })[];
}

/** The objects of the state that use one of `targets`, by kind, each with the class it uses. */
const classUses = (
  state: ClassState,
  targets: readonly ClassRef[],
): ClassUses & { readonly first: (ClassRef & { readonly user: string }) | undefined } => {
  const scope = scopeOf(state);
  const hit = (found: ClassRef | undefined) =>
    found === undefined ? undefined : targets.find((item) => sameRef(item, found));
  let first: (ClassRef & { readonly user: string }) | undefined;
  /** The target a use names, once the term is the first that does. */
  let current: ClassRef | undefined;
  const note = (found: ClassRef | undefined, user: string) => {
    const target = hit(found);
    if (target !== undefined && first === undefined) {
      first = { ...target, user };
    }
    current ??= target;
    return target !== undefined;
  };
  const indexes: (TableIdentity & { class: ClassRef })[] = [];
  const constraints: { class: ClassRef; key: string; name: string }[] = [];
  const tables: (TableIdentity & { class: ClassRef })[] = [];
  const types: (TableIdentity & { class: ClassRef })[] = [];
  const label = ({ name, schema }: TableIdentity): string =>
    schema === defaultNamespace ? name : `${schema}.${name}`;
  for (const { index, table } of state.indexes.values()) {
    const owner = state.relations.get(table);
    const method = indexMethod(index);
    const identity = {
      name: index.name,
      schema: (state.relations.get(table) ?? state.views.get(table)!).identity.schema!,
    };
    current = undefined;
    if (
      termsOf(index.terms as unknown as SchemaValue).some((term) =>
        note(resolved(scope, method, term, columnType(owner, term)), `index ${label(identity)}`),
      )
    ) {
      indexes.push({ ...identity, class: current! });
    }
  }
  for (const [key, table] of state.relations) {
    for (const item of table.constraints ?? []) {
      const name = item.properties["name"];
      if (item.kind !== "Exclude" || typeof name !== "string") {
        continue;
      }
      const method = String(item.properties["method"] ?? "btree");
      current = undefined;
      if (
        termsOf(item.properties["elements"]).some((term) =>
          note(
            resolved(scope, method, term, columnType(table, term)),
            `constraint ${name} on table ${label(table.identity)}`,
          ),
        )
      ) {
        constraints.push({ class: current!, key, name });
      }
    }
    const partition = partitionKey(table);
    current = undefined;
    if (
      partition !== undefined &&
      partition.key.some((term) =>
        note(
          resolved(scope, partition.method, term, columnType(table, term)),
          `table ${label(table.identity)}`,
        ),
      )
    ) {
      tables.push({ ...table.identity, class: current! });
    }
  }
  for (const type of state.types?.values() ?? []) {
    current = undefined;
    if (
      type.kind === "range" &&
      note(rangeClass(scope, type.definition), `type ${label(type.identity)}`)
    ) {
      types.push({ ...type.identity, class: current! });
    }
  }
  return { constraints, first, indexes, tables, types };
};

/**
 * The objects of a model that use one of `targets` (a migration's before or after model): the
 * indexes of tables and materialized views, exclusion constraints, partition keys and range types.
 */
export const modelClassUses = (model: DatabaseSchema, targets: readonly ClassRef[]): ClassUses => {
  const relations = new Map(model.tables.map((table) => [tableKey(table.identity), table]));
  const views = new Map((model.views ?? []).map((view) => [tableKey(view.identity), view]));
  const indexes = new Map<string, { readonly index: DatabaseIndex; readonly table: string }>();
  for (const table of model.tables) {
    for (const index of table.indexes ?? []) {
      indexes.set(tableKey({ name: index.name, schema: table.identity.schema! }), {
        index,
        table: tableKey(table.identity),
      });
    }
  }
  for (const view of model.views ?? []) {
    for (const index of viewIndexes(view)) {
      indexes.set(tableKey({ name: index.name, schema: view.identity.schema! }), {
        index,
        table: tableKey(view.identity),
      });
    }
  }
  return classUses(
    {
      indexes,
      operatorFamilies: new Map(
        (model.operatorFamilies ?? []).map((item) => [operatorFamilyKey(item), item]),
      ),
      relations,
      types: new Map((model.types ?? []).map((type) => [tableKey(type.identity), type])),
      views,
    },
    targets,
  );
};

/**
 * `DROP OPERATOR CLASS | FAMILY` of `targets` (the class, or the classes of the family): what uses
 * them refuses it, or with `cascade` goes with them (an index or exclusion constraint, the
 * partitioned table whose key names the class, the range type). `describe` is PostgreSQL's name of
 * the dropped object.
 */
export const dropClassUses = (
  state: Structure,
  targets: readonly ClassRef[],
  describe: string,
  cascade: boolean,
): Refusal | undefined => {
  const found = classUses(state, targets);
  if (found.first === undefined) {
    return undefined;
  }
  if (!cascade) {
    return {
      code: "DependentObject",
      reason: `cannot drop ${describe} because other objects depend on it (${found.first.user} depends on operator class ${
        found.first.schema === defaultNamespace ? "" : `${found.first.schema}.`
      }${found.first.name} for access method ${found.first.method})`,
    };
  }
  const tables = found.tables.filter((identity) => state.relations.has(tableKey(identity)));
  if (tables.length > 0) {
    const refused = ops().dropTables(state, tables.map(tableKey), true);
    if (refused !== undefined) {
      return refused;
    }
  }
  const types = found.types.filter((identity) => state.types?.has(tableKey(identity)));
  if (types.length > 0) {
    const refused = ops().dropTypes(state as TypeStructure, types, true);
    if (refused !== undefined) {
      return refused;
    }
  }
  for (const { key, name } of found.constraints) {
    if (state.relations.has(key)) {
      const refused = ops().dropConstraint(state, key, name, true, true);
      if (refused !== undefined) {
        return refused;
      }
    }
  }
  const indexes = found.indexes.filter((identity) => state.indexes.has(tableKey(identity)));
  return indexes.length > 0 ? ops().dropIndexes(state, indexes, true, true) : undefined;
};

/**
 * `ALTER OPERATOR CLASS … RENAME | SET SCHEMA`: the terms that write the class `from` now write
 * `to`. A class that is a default is written nowhere and stays so.
 */
export const renameClassUses = (state: Structure, from: ClassRef, to: ClassRef): void => {
  const scope = scopeOf(state);
  const rewrite = (method: string, term: SchemaValue): SchemaValue => {
    const written = resolved(scope, method, term, undefined);
    if (written === undefined || !sameRef(written, from) || !isRecord(term)) {
      return term;
    }
    const { opclassSchema: _schema, ...rest } = term;
    return {
      ...rest,
      opclass: to.name,
      ...(to.schema === defaultNamespace ? {} : { opclassSchema: to.schema }),
    };
  };
  const changed = (method: string, terms: readonly SchemaValue[]) => {
    const next = terms.map((term) => rewrite(method, term));
    return next.some((term, at) => term !== terms[at]) ? next : undefined;
  };
  for (const [table, indexes] of state.tableIndexes) {
    let touched = false;
    const next = indexes.map((index) => {
      const terms = changed(indexMethod(index), termsOf(index.terms as unknown as SchemaValue));
      touched ||= terms !== undefined;
      return terms === undefined ? index : ({ ...index, terms } as unknown as DatabaseIndex);
    });
    if (touched) {
      ops().setIndexes(state, table, next);
    }
  }
  for (const [key, table] of state.relations) {
    let next = table;
    const constraints = (table.constraints ?? []).map((item): Constraint => {
      const elements = changed(
        String(item.properties["method"] ?? "btree"),
        termsOf(item.properties["elements"]),
      );
      return item.kind !== "Exclude" || elements === undefined
        ? item
        : { ...item, properties: { ...item.properties, elements } };
    });
    if (constraints.some((item, at) => item !== table.constraints![at])) {
      next = { ...next, constraints };
    }
    const partition = partitionKey(table);
    const key_ = partition === undefined ? undefined : changed(partition.method, partition.key);
    if (partition !== undefined && key_ !== undefined) {
      next = {
        ...next,
        options: {
          ...table.options,
          [partitionByOption]: { ...(table.options![partitionByOption] as object), key: key_ },
        } as typeof table.options,
      };
    }
    if (next !== table) {
      state.relations.set(key, next);
    }
  }
  for (const [key, type] of state.types ?? []) {
    if (
      type.kind === "range" &&
      sameRefOrUndefined(explicitRangeClass(scope, type.definition), from)
    ) {
      const { [opclassSchemaKey]: _schema, ...definition } = type.definition;
      (state.types as Map<string, DatabaseType>).set(key, {
        ...type,
        definition: {
          ...definition,
          [opclassKey]: to.name,
          ...(to.schema === defaultNamespace ? {} : { [opclassSchemaKey]: to.schema }),
        },
      });
    }
  }
};

const sameRefOrUndefined = (a: ClassRef | undefined, b: ClassRef): boolean =>
  a !== undefined && sameRef(a, b);

/** The class a range type writes, not the default of its subtype. */
const explicitRangeClass = (
  scope: ClassScope,
  definition: { readonly [key: string]: SchemaValue },
): ClassRef | undefined =>
  definition[opclassKey] === undefined ? undefined : rangeClass(scope, definition);

/**
 * Removes the class `identity` of the family `familyKey` where a cascade drops it (a function, an
 * operator, a type or an extension it depends on), and what uses it with it.
 */
export const removeClassWithUses = (
  state: Structure,
  familyKey: string,
  identity: TableIdentity,
): Refusal | undefined => {
  const family = state.operatorFamilies?.get(familyKey);
  if (family === undefined) {
    return undefined;
  }
  const refusal = dropClassUses(
    state,
    [{ method: family.method, name: identity.name, schema: identity.schema! }],
    "",
    true,
  );
  removeClass(state.operatorFamilies, state.accessMethods ?? new Map(), familyKey, identity);
  return refusal;
};
