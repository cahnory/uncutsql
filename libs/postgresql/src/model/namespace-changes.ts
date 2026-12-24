// `DROP SCHEMA` (ADR 0036 slice S5-5) and `ALTER SCHEMA … RENAME TO` (ADR 0061 Decision 6.2).
import {
  functionKey,
  operatorFamilyKey,
  operatorKey,
  policyKey,
  ruleKey,
  statisticsKey,
  tableKey,
  textSearchKey,
} from "@uncutsql/core";
import type {
  DatabaseCollation,
  DatabaseExtension,
  DatabaseNamespace,
  DatabaseOperatorFamily,
  TableIdentity,
} from "@uncutsql/core";

import { isOwnerWord } from "../codecs/alter-table.ts";
import {
  bodyReadersOf,
  describedOperator,
  dropFunctions,
  dropLosses,
  dropOperators,
  dropTables,
  moveComments,
  moveTable,
  releaseSequence,
  relocateSequence,
  removeTextSearch,
  removeViews,
  saved,
  slot,
} from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import { domainCollationSchemaKey } from "./collation-keys.ts";
import { qualifyPublicCollations } from "./collations.ts";
import {
  dropSchemaDefaultPrivileges,
  renameSchemaDefaultPrivileges,
} from "./default-privilege-entries.ts";
import { dropExtension } from "./extension-changes.ts";
import type { MemberDrops } from "./extension-members.ts";
import { classSlotKey } from "./extension-structure.ts";
import { writtenName } from "./extensions/declarations.ts";
import { defaultNamespace, namespaceIdentity, ownerOption, predefinedOption } from "./identity.ts";
import { forgetSlot } from "./label-slots.ts";
import { classRefs, dropClassUses, renameClassUses } from "./operator-class-uses.ts";
import { withoutClass, withoutSortFamily } from "./operator-family-members.ts";
import { dropPublicationMembers, renamePublicationSchema } from "./publications.ts";
import { mapChildren } from "./query-nodes.ts";
import { dropTypes, relocateType } from "./type-changes.ts";
import type { TypeStructure } from "./type-changes.ts";
import { isMaterialized } from "./views.ts";

/** `TypeStructure` with what else a schema can hold. Externals are those declared so far. */
export interface NamespaceStructure extends TypeStructure {
  readonly collations: Map<string, DatabaseCollation>;
  readonly extensions: DatabaseExtension[];
  readonly externalExtensions: readonly DatabaseExtension[];
  readonly namespaces: Map<string, DatabaseNamespace>;
}

/** Each object that lives in a schema, as messages write it, with its schema. */
function* residents(state: NamespaceStructure): Generator<readonly [string, string | undefined]> {
  const named = (kind: string, { name, schema }: TableIdentity) =>
    [`${kind} ${schema}.${name}`, schema] as const;
  for (const table of state.relations.values()) {
    yield named("table", table.identity);
  }
  for (const view of state.views.values()) {
    yield named(isMaterialized(view) ? "materialized view" : "view", view.identity);
  }
  for (const sequence of state.sequences.values()) {
    yield named("sequence", sequence.identity);
  }
  for (const fn of state.functions.values()) {
    yield named("function", fn.identity);
  }
  for (const item of state.enums.values()) {
    yield named("type", item.identity);
  }
  for (const item of state.domains.values()) {
    yield named("domain", item.identity);
  }
  for (const item of state.collations.values()) {
    yield named("collation", item.identity);
  }
  for (const item of state.statistics?.values() ?? []) {
    yield named("statistics object", item.identity);
  }
  for (const item of state.conversions?.values() ?? []) {
    yield named("conversion", item.identity);
  }
  for (const item of state.textSearch?.values() ?? []) {
    yield named(`text search ${item.kind}`, item.identity);
  }
  for (const item of state.operators?.values() ?? []) {
    yield named("operator", item.identity);
  }
  for (const family of state.operatorFamilies?.values() ?? []) {
    yield [
      `operator family ${family.identity.schema}.${family.identity.name} for access method ${family.method}`,
      family.identity.schema,
    ];
    // A class in the schema of its family depends on the family, which PostgreSQL reports.
    for (const item of family.classes ?? []) {
      if (item.identity.schema !== family.identity.schema) {
        yield [
          `operator class ${item.identity.schema}.${item.identity.name} for access method ${family.method}`,
          item.identity.schema,
        ];
      }
    }
  }
  for (const extension of state.extensions) {
    yield [`extension ${writtenName(extension.name)}`, extension.schema];
  }
  // An external is never in a managed schema (ADR 0024 Decision 3), so it holds the schema too.
  for (const table of state.declaredExternalTables) {
    yield named("external table", table.identity);
  }
  for (const fn of state.declaredExternalFunctions) {
    yield named("external function", fn.identity);
  }
  for (const item of state.externalEnums) {
    yield named("external type", item.identity);
  }
  for (const extension of state.externalExtensions) {
    yield [`external extension ${writtenName(extension.name)}`, extension.schema];
  }
}

/**
 * Which objects a cascading drop takes, by the list that holds them (a `Slot`, `statistics object`
 * or `extensions`, whose key is the name) and their key.
 */
export type Selected = (
  list: string,
  key: string,
  item: { readonly identity?: TableIdentity; readonly schema?: string },
) => boolean;

/** The objects that live in one of `schemas`. */
const inSchemas =
  (schemas: ReadonlySet<string>): Selected =>
  (_list, _key, item) =>
    schemas.has((item.identity?.schema ?? item.schema)!);

/** The keys of the objects of `map`, the list `list`, that `selected` takes. */
const keysIn = <T extends { readonly identity: TableIdentity }>(
  map: ReadonlyMap<string, T>,
  list: string,
  selected: Selected,
): string[] => [...map].filter(([key, item]) => selected(list, key, item)).map(([key]) => key);

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/** The selected collations to extensions, once everything that depends on them is gone. */
const dropHeld = (
  state: NamespaceStructure,
  selected: Selected,
  collationUsers: (identity: TableIdentity) => readonly string[],
): Refusal | undefined => {
  for (const key of keysIn(state.collations, "collations", selected)) {
    const identity = state.collations.get(key)!.identity;
    const users = collationUsers(identity);
    if (users.length > 0) {
      return {
        code: "DependentObject",
        reason: `collation ${label(identity)} is used by ${users.join(", ")}; CASCADE would drop them, which is not modelled`,
      };
    }
    state.collations.delete(key);
  }
  if (state.conversions !== undefined) {
    keysIn(state.conversions, "conversions", selected).forEach((key) =>
      state.conversions!.delete(key),
    );
  }
  if (state.textSearch !== undefined) {
    // A template takes the dictionaries that name it, in whatever schema.
    keysIn(state.textSearch, "textSearch", selected).forEach((key) => removeTextSearch(state, key));
  }
  // The selected families and classes go with the members that name them as a sort family.
  const methods = state.accessMethods ?? new Map();
  // What uses a class that goes (an index, an exclusion constraint, a partition key, a range type) goes too.
  const classGoes = (familyKey: string, item: { readonly identity: TableIdentity }) =>
    selected("operatorClasses", classSlotKey(familyKey, item.identity), item);
  dropClassUses(
    state,
    classRefs(
      [...(state.operatorFamilies ?? [])].map(([key, family]) =>
        selected("operatorFamilies", key, family)
          ? family
          : {
              ...family,
              classes: (family.classes ?? []).filter((item) => classGoes(key, item)),
            },
      ),
    ),
    "",
    true,
  );
  for (const [key, family] of state.operatorFamilies ?? []) {
    if (selected("operatorFamilies", key, family)) {
      state.operatorFamilies!.delete(key);
      withoutSortFamily(state.operatorFamilies!, methods, family);
      continue;
    }
    const kept = (family.classes ?? []).reduce<DatabaseOperatorFamily>(
      (current, item) => (classGoes(key, item) ? withoutClass(current, item, methods) : current),
      family,
    );
    state.operatorFamilies!.set(key, kept);
  }
  if (state.operators !== undefined) {
    const gone = keysIn(state.operators, "operators", selected);
    const refused =
      gone.length === 0
        ? undefined
        : dropOperators(
            state,
            new Map(gone.map((key) => [key, describedOperator(state.operators!.get(key))])),
            true,
          );
    if (refused !== undefined) {
      return refused;
    }
  }
  for (const extension of state.extensions.filter((item) =>
    selected("extensions", item.name, item),
  )) {
    const refusal = dropExtension(state, extension.name, schemaDropper(state, collationUsers));
    if (refusal !== undefined) {
      return refusal;
    }
  }
  return undefined;
};

/**
 * `DROP SCHEMA … CASCADE` and `DROP OWNED`: every selected object goes, with what depends on it
 * elsewhere. Each kind goes through the helper of its own `DROP … CASCADE`, tables first.
 */
export const cascadeResidents = (
  state: NamespaceStructure,
  selected: Selected,
  collationUsers: (identity: TableIdentity) => readonly string[],
): Refusal | undefined => {
  const tables = keysIn(state.relations, "relations", selected);
  const droppedTables = tables.length > 0 ? dropTables(state, tables, true) : undefined;
  if (droppedTables !== undefined) {
    return droppedTables;
  }
  // The functions that read a view go with it.
  const functions = new Map<string, string>();
  const views = keysIn(state.views, "views", selected);
  for (const key of views) {
    bodyReadersOf(state, key).forEach((written, name) => functions.set(name, written));
  }
  removeViews(state, views);
  const sequences = new Set(keysIn(state.sequences, "sequences", selected));
  for (const key of sequences) {
    releaseSequence(state, key);
    state.sequences.delete(key);
  }
  moveComments(state, (kind, owner, name) =>
    kind === "sequence" && sequences.has(owner) ? undefined : slot(kind, owner, name),
  );
  keysIn(state.functions, "functions", selected).forEach((key) =>
    functions.set(key, label(state.functions.get(key)!.identity)),
  );
  const droppedFunctions = functions.size > 0 ? dropFunctions(state, functions, true) : undefined;
  if (droppedFunctions !== undefined) {
    return droppedFunctions;
  }
  // The selected statistics, whatever their table: tables and views took their own already.
  if (state.statistics !== undefined) {
    keysIn(state.statistics, "statistics object", selected).forEach((key) =>
      state.statistics!.delete(key),
    );
  }
  const domains = keysIn(state.domains, "domains", selected);
  const types = [
    ...keysIn(state.enums, "enums", selected).map((key) => state.enums.get(key)!.identity),
    ...keysIn(state.types, "types", selected).map((key) => state.types.get(key)!.identity),
    ...domains.map((key) => state.domains.get(key)!.identity),
  ];
  const droppedTypes = types.length > 0 ? dropTypes(state, types, true) : undefined;
  if (droppedTypes !== undefined) {
    return droppedTypes;
  }
  for (const key of domains) {
    state.domains.delete(key);
    forgetSlot(state.comments, JSON.stringify(["domain", key]));
  }
  return dropHeld(state, selected, collationUsers);
};

/** What `DROP SCHEMA` takes: the names, `IF EXISTS`, `CASCADE`, and where a collation is used. */
export interface SchemaDrop {
  readonly cascade: boolean;
  readonly collationUsers: (identity: TableIdentity) => readonly string[];
  readonly ifExists: boolean;
  readonly names: readonly string[];
}

/**
 * `DROP SCHEMA` of a list, all or none. With `ifExists`, a missing name is skipped. Without
 * `cascade`, a schema that holds anything refuses; with it, everything it holds goes, and what
 * depends on it elsewhere. An external object holds its schema either way. `public` is no
 * different (ADR 0061 Decisions 2.6 and 6.2).
 */
export const dropNamespaces = (
  state: NamespaceStructure,
  { cascade, collationUsers, ifExists, names }: SchemaDrop,
): Refusal | undefined => {
  const missing = names.find((name) => !state.namespaces.has(name));
  if (missing !== undefined && !ifExists) {
    return {
      code: "UndeclaredNamespace",
      missing: JSON.stringify(["namespace", missing]),
      reason: `schema ${missing} is not declared by an earlier statement`,
    };
  }
  const schemas = new Set(names.filter((name) => state.namespaces.has(name)));
  for (const [resident, schema] of residents(state)) {
    if (schemas.has(schema!) && (!cascade || resident.startsWith("external "))) {
      return { code: "DependentObject", reason: `${resident} depends on schema ${schema}` };
    }
  }
  const restore = saved(state);
  const refusal = cascade ? cascadeResidents(state, inSchemas(schemas), collationUsers) : undefined;
  if (refusal !== undefined) {
    restore();
    return refusal;
  }
  dropPublicationMembers(
    state.publications,
    () => false,
    (schema) => schemas.has(schema),
  );
  dropPublicationMembers(
    state.externalPublicationMembers,
    () => false,
    (schema) => schemas.has(schema),
  );
  for (const name of schemas) {
    state.namespaces.delete(name);
    forgetSlot(state.comments, JSON.stringify(["namespace", name]));
  }
  if (state.defaultPrivileges !== undefined) {
    dropSchemaDefaultPrivileges(state.defaultPrivileges, schemas);
  }
  return undefined;
};

/**
 * The key an object of `from` has once the schema is `to`: keys that name an object by
 * `[catalog, schema, …]` (`tableKey`, `functionKey`, whose signature is requalified too).
 */
/** The slot kinds whose key is a name, not `[catalog, schema, name]`. */
const plainNames: ReadonlySet<string> = new Set([
  "eventTrigger",
  "extension",
  "foreignDataWrapper",
  "language",
  "publication",
  "server",
  "subscription",
]);

export const qualifiedKeyMover =
  (from: string, to: string) =>
  (key: string): string => {
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts) || parts[1] !== from) {
      return key;
    }
    return JSON.stringify(requalified([parts[0], to, ...parts.slice(2)], from, to));
  };

/** The fields that hold the schema of a qualified name in the model. */
const qualifierFields = new Set(["schema", "collationSchema", domainCollationSchemaKey]);

/**
 * `value` with every name qualified by the schema `from` qualified by `to`, and the same object
 * where nothing changes. A schema rename keeps every object's name, so the qualifier is all that
 * changes: PostgreSQL holds references by OID.
 */
const requalified = (value: unknown, from: string, to: string): unknown =>
  mapChildren(value, (item, key) =>
    key !== undefined && qualifierFields.has(key) && item === from
      ? to
      : requalified(item, from, to),
  );

/** `map` with `move` applied to its keys and values. */
const rekey = <T>(map: Map<string, T>, move: (key: string, item: T) => readonly [string, T]) => {
  const entries = [...map].map(([key, item]) => move(key, item));
  map.clear();
  entries.forEach(([key, item]) => map.set(key, item));
};

/**
 * Every object of `from` into `to` and every reference to it. Tables, sequences and types move
 * with the helpers of `ALTER TABLE`, `ALTER SEQUENCE` and `ALTER TYPE … SET SCHEMA`, which carry
 * their dependents; what has no move of its own (views, routines, collations, extensions, the
 * objects of an extension) is requalified, with the keys and comments that name it.
 */
const moveResidents = (
  state: NamespaceStructure,
  from: string,
  to: string,
): Refusal | undefined => {
  const inFrom = inSchemas(new Set([from]));
  // The terms that write a class of the schema write its new name.
  for (const ref of classRefs(state.operatorFamilies?.values() ?? [])) {
    if (ref.schema === from) {
      renameClassUses(state, ref, { ...ref, schema: to });
    }
  }
  for (const key of keysIn(state.relations, "relations", inFrom)) {
    const refusal = moveTable(state, key, to);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  for (const key of keysIn(state.sequences, "sequences", inFrom)) {
    const identity = state.sequences.get(key)!.identity;
    const refusal = relocateSequence(
      state,
      key,
      { ...identity, schema: to },
      { relation: key, schema: to },
    );
    if (refusal !== undefined) {
      return refusal;
    }
  }
  const types = [
    ...state.enums.values(),
    ...state.types.values(),
    ...state.domains.values(),
  ].flatMap(({ identity }) => (identity.schema === from ? [identity] : []));
  for (const identity of types) {
    const refusal = relocateType(state, identity, { ...identity, schema: to });
    if (refusal !== undefined) {
      return refusal;
    }
  }
  const publicCollations = new Set(
    from === defaultNamespace
      ? keysIn(state.collations, "collations", inFrom).map((key) => state.collations.get(key)!.name)
      : [],
  );
  const value = <T>(item: T): T =>
    requalified(
      publicCollations.size === 0 ? item : qualifyPublicCollations(item, publicCollations, to),
      from,
      to,
    ) as T;
  const key = qualifiedKeyMover(from, to);
  const identified =
    <T extends { readonly identity: TableIdentity }>() =>
    (_key: string, item: T): readonly [string, T] => {
      const next = value(item);
      return [tableKey(next.identity), next];
    };
  renamePublicationSchema(state.publications, from, to);
  renamePublicationSchema(state.externalPublicationMembers, from, to);
  rekey(state.relations, identified());
  rekey(state.views, identified());
  rekey(state.sequences, identified());
  rekey(state.enums, identified());
  rekey(state.types, identified());
  rekey(state.domains, identified());
  rekey(state.collations, identified());
  if (state.conversions !== undefined) {
    rekey(state.conversions, identified());
  }
  if (state.textSearch !== undefined) {
    rekey(state.textSearch, (_key, item) => {
      const next = value(item);
      return [textSearchKey(next), next];
    });
  }
  if (state.operators !== undefined) {
    rekey(state.operators, (_key, item) => {
      const next = value(item);
      return [operatorKey(next), next];
    });
  }
  if (state.operatorFamilies !== undefined) {
    rekey(state.operatorFamilies, (_key, item) => {
      const next = value(item);
      return [operatorFamilyKey(next), next];
    });
  }
  rekey(state.functions, (_key, item) => [functionKey(value(item)), value(item)]);
  // Event trigger names are not schema-qualified: the key stays, the executed function follows.
  if (state.eventTriggers !== undefined) {
    rekey(state.eventTriggers, (name, item) => [name, value(item)]);
  }
  rekey(state.triggers, (_key, item) => {
    const next = value(item);
    return [JSON.stringify([tableKey(next.target), next.name]), next];
  });
  if (state.rules !== undefined) {
    rekey(state.rules, (_key, item) => {
      const next = value(item);
      return [ruleKey(next), next];
    });
  }
  if (state.policies !== undefined) {
    rekey(state.policies, (_key, item) => {
      const next = value(item);
      return [policyKey(next), next];
    });
  }
  if (state.statistics !== undefined) {
    rekey(state.statistics, (_key, item) => {
      const next = value(item);
      return [statisticsKey(next), next];
    });
  }
  rekey(state.tableIndexes, (table, list) => [key(table), value(list)]);
  rekey(state.indexes, (index, entry) => [
    key(index),
    { index: value(entry.index), table: key(entry.table) },
  ]);
  state.extensions.splice(0, Infinity, ...state.extensions.map(value));
  moveComments(
    state,
    (kind, owner, name) => {
      if (kind === "namespace") {
        return slot(kind, owner === from ? to : owner, name);
      }
      // A built-in object never moves.
      if (kind === "builtin") {
        return slot(kind, owner, name);
      }
      return slot(kind, plainNames.has(kind) ? owner : key(owner), name);
    },
    key,
  );
  return undefined;
};

/**
 * `ALTER SCHEMA from RENAME TO to` (ADR 0061 Decision 6.2): every object of `from`, and every name
 * qualified by it, follows. The schema keeps its options except `postgresql:predefined`: a renamed
 * `public` is an ordinary schema, and `public` is absent. Checked in PostgreSQL's order
 * (`RenameSchema`, `schemacmds.c`): the schema exists, then the new name is free.
 */
export const renameNamespace = (
  state: NamespaceStructure,
  from: string,
  to: string,
): Refusal | undefined => {
  const namespace = state.namespaces.get(from);
  if (namespace === undefined) {
    return {
      code: "UndeclaredNamespace",
      missing: JSON.stringify(["namespace", from]),
      reason: `schema "${from}" does not exist, or no earlier statement declares it`,
    };
  }
  if (state.namespaces.has(to)) {
    return { code: "DuplicateNamespace", reason: `schema "${to}" already exists` };
  }
  const restore = saved(state);
  const refusal = moveResidents(state, from, to);
  if (refusal !== undefined) {
    restore();
    return refusal;
  }
  const { [predefinedOption]: _predefined, ...options } = namespace.options ?? {};
  if (state.defaultPrivileges !== undefined) {
    renameSchemaDefaultPrivileges(state.defaultPrivileges, from, to);
  }
  state.namespaces.delete(from);
  state.namespaces.set(to, { ...namespace, identity: namespaceIdentity(to), name: to, options });
  return undefined;
};

/** `ALTER SCHEMA … OWNER TO role`: a role word leaves the owner out (ADR 0061 Decision 2.3). */
export const ownedNamespace = (namespace: DatabaseNamespace, role: string): DatabaseNamespace => {
  const { [ownerOption]: _owner, ...options } = namespace.options ?? {};
  return {
    ...namespace,
    options: isOwnerWord(role) ? options : { ...options, [ownerOption]: role },
  };
};

/** The tables that `DROP SCHEMA` of `names` drops from `state`, which is left as it was. */
export const schemaDropTables = (
  state: NamespaceStructure,
  drop: SchemaDrop,
): readonly TableIdentity[] => {
  return dropLosses(state, () => dropNamespaces(state, drop)).tables;
};

/** What `DROP EXTENSION` asks of its caller for `state`: who uses a collation, and `DROP SCHEMA`. */
export const schemaDropper = (
  state: NamespaceStructure,
  collationUsers: (identity: TableIdentity) => readonly string[],
): MemberDrops => ({
  collationUsers,
  dropSchemas: (names, cascade) =>
    dropNamespaces(state, { cascade, collationUsers, ifExists: false, names }),
});
