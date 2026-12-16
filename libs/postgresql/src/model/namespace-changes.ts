// `DROP SCHEMA` (ADR 0036 slice S5-5).
import type {
  DatabaseCollation,
  DatabaseExtension,
  DatabaseNamespace,
  TableIdentity,
} from "@uncutsql/core";

import {
  bodyReadersOf,
  dropFunctions,
  dropTables,
  moveComments,
  releaseSequence,
  removeViews,
  slot,
} from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import { dropExtension } from "./extension-changes.ts";
import { writtenName } from "./extensions/declarations.ts";
import { dropTypes } from "./type-changes.ts";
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

/** What a schema holds, as the keys of `map` whose object is in one of `schemas`. */
const keysIn = <T extends { readonly identity: TableIdentity }>(
  map: ReadonlyMap<string, T>,
  schemas: ReadonlySet<string>,
): string[] =>
  [...map].filter(([, item]) => schemas.has(item.identity.schema!)).map(([key]) => key);

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/** The maps and lists of `state`, with their content, to put back when a change is refused. */
const saved = (state: object): (() => void) => {
  const copies = Object.values(state).flatMap((value): (() => void)[] => {
    if (value instanceof Map) {
      const entries = [...value];
      return [
        () => {
          value.clear();
          entries.forEach(([key, item]) => value.set(key, item));
        },
      ];
    }
    if (Array.isArray(value)) {
      const items = [...value];
      return [() => value.splice(0, Infinity, ...items)];
    }
    return [];
  });
  return () => copies.forEach((restore) => restore());
};

/** The collations, then the extensions of `schemas`, once everything that depends on them is gone. */
const dropHeld = (
  state: NamespaceStructure,
  schemas: ReadonlySet<string>,
  collationUsers: (identity: TableIdentity) => readonly string[],
): Refusal | undefined => {
  for (const key of keysIn(state.collations, schemas)) {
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
  for (const extension of state.extensions.filter((item) => schemas.has(item.schema!))) {
    const refusal = dropExtension(state, extension.name);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  return undefined;
};

/**
 * `DROP SCHEMA … CASCADE`: every object of the schemas goes, with what depends on it elsewhere.
 * Each kind goes through the helper of its own `DROP … CASCADE`, tables first.
 */
const cascadeResidents = (
  state: NamespaceStructure,
  schemas: ReadonlySet<string>,
  collationUsers: (identity: TableIdentity) => readonly string[],
): Refusal | undefined => {
  const tables = keysIn(state.relations, schemas);
  const droppedTables = tables.length > 0 ? dropTables(state, tables, true) : undefined;
  if (droppedTables !== undefined) {
    return droppedTables;
  }
  // The functions that read a view go with it.
  const functions = new Map<string, string>();
  const views = keysIn(state.views, schemas);
  for (const key of views) {
    bodyReadersOf(state, key).forEach((written, name) => functions.set(name, written));
  }
  removeViews(state, views);
  const sequences = new Set(keysIn(state.sequences, schemas));
  for (const key of sequences) {
    releaseSequence(state, key);
    state.sequences.delete(key);
  }
  moveComments(state, (kind, owner, name) =>
    kind === "sequence" && sequences.has(owner) ? undefined : slot(kind, owner, name),
  );
  keysIn(state.functions, schemas).forEach((key) =>
    functions.set(key, label(state.functions.get(key)!.identity)),
  );
  const droppedFunctions = functions.size > 0 ? dropFunctions(state, functions, true) : undefined;
  if (droppedFunctions !== undefined) {
    return droppedFunctions;
  }
  const domains = keysIn(state.domains, schemas);
  const types = [
    ...keysIn(state.enums, schemas).map((key) => state.enums.get(key)!.identity),
    ...keysIn(state.types, schemas).map((key) => state.types.get(key)!.identity),
    ...domains.map((key) => state.domains.get(key)!.identity),
  ];
  const droppedTypes = types.length > 0 ? dropTypes(state, types, true) : undefined;
  if (droppedTypes !== undefined) {
    return droppedTypes;
  }
  for (const key of domains) {
    state.domains.delete(key);
    state.comments.delete(JSON.stringify(["domain", key]));
  }
  return dropHeld(state, schemas, collationUsers);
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
  const refusal = cascade ? cascadeResidents(state, schemas, collationUsers) : undefined;
  if (refusal !== undefined) {
    restore();
    return refusal;
  }
  for (const name of schemas) {
    state.namespaces.delete(name);
    state.comments.delete(JSON.stringify(["namespace", name]));
  }
  return undefined;
};

/** The tables that `DROP SCHEMA` of `names` drops from `state`, which is left as it was. */
export const schemaDropTables = (
  state: NamespaceStructure,
  drop: SchemaDrop,
): readonly TableIdentity[] => {
  const before = [...state.relations];
  const restore = saved(state);
  const refusal = dropNamespaces(state, drop);
  const gone = refusal === undefined ? before.filter(([key]) => !state.relations.has(key)) : [];
  restore();
  return gone.map(([, table]) => table.identity);
};
