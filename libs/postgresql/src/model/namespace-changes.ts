// `DROP SCHEMA` (ADR 0036 slice S5-5).
import type {
  DatabaseCollation,
  DatabaseExtension,
  DatabaseNamespace,
  TableIdentity,
} from "@uncutsql/core";

import type { Refusal } from "./alterations.ts";
import { writtenName } from "./extensions/declarations.ts";
import { predefinedNamespaces } from "./identity.ts";
import type { TypeStructure } from "./type-changes.ts";
import { isMaterialized } from "./views.ts";

/** `TypeStructure` with what else a schema can hold. Externals are those declared so far. */
export interface NamespaceStructure extends TypeStructure {
  readonly collations: ReadonlyMap<string, DatabaseCollation>;
  readonly extensions: readonly DatabaseExtension[];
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

/** `DROP SCHEMA`: the schema exists and holds nothing. */
export const dropNamespace = (state: NamespaceStructure, name: string): Refusal | undefined => {
  if (!state.namespaces.has(name)) {
    return {
      code: "UndeclaredNamespace",
      missing: JSON.stringify(["namespace", name]),
      reason: `schema ${name} is not declared by an earlier statement`,
    };
  }
  if (predefinedNamespaces.includes(name)) {
    return {
      code: "IncompatibleChange",
      reason: `schema ${name} exists in every database, and dropping it is not supported yet`,
    };
  }
  for (const [resident, schema] of residents(state)) {
    if (schema === name) {
      return { code: "DependentObject", reason: `${resident} depends on schema ${name}` };
    }
  }
  state.namespaces.delete(name);
  state.comments.delete(JSON.stringify(["namespace", name]));
  return undefined;
};
