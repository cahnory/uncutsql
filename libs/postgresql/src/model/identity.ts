import type { DatabaseNamespace, NamespaceIdentity, TableIdentity } from "@uncutsql/core";

/*
 * Model identities of ADR 0003 Decision 5. A PostgreSQL connection sees one database, so
 * `catalog` is always omitted; `schema` is the namespace and `name` the semantic name, which the
 * decoder has already folded (bare) or kept verbatim (quoted).
 */

/**
 * The namespace of unqualified names under the start value of `search_path`, `public`. A statement
 * that runs under another value has its names qualified before replay reads it
 * (`model/search-path.ts`), so every resolver reads a missing schema as this one.
 */
export const defaultNamespace = "public";

/** The option that marks a namespace every database already has: no `CREATE SCHEMA` is written. */
export const predefinedOption = "postgresql:predefined";

/** The option of the role a schema is created `AUTHORIZATION`, written as a role name. */
export const ownerOption = "postgresql:owner";

/**
 * The key of an object that is a member of an extension, holding the extension's name: in the
 * `options` of schemas, tables, views and enums, and in the `definition` of the other kinds
 * (ADR 0061 Decision 13, planner item 1).
 */
export const memberOfKey = "postgresql:memberOf";

/** The namespaces that exist in a fresh database and that a schema document cannot create. */
export const predefinedNamespaces: readonly string[] = Object.freeze([defaultNamespace]);

/** The identity of a relation: an unqualified name resolves to `public`. */
export const relationIdentity = (schema: string | undefined, name: string): TableIdentity => ({
  name,
  schema: schema ?? defaultNamespace,
});

export const namespaceIdentity = (name: string): NamespaceIdentity => ({ name });

/** The model of a namespace, predefined or declared by `CREATE SCHEMA`. */
export const namespaceModel = (name: string, owner?: string): DatabaseNamespace => ({
  identity: namespaceIdentity(name),
  name,
  options: {
    ...(predefinedNamespaces.includes(name) ? { [predefinedOption]: true } : {}),
    ...(owner === undefined ? {} : { [ownerOption]: owner }),
  },
});

/** `NAMEDATALEN - 1`: PostgreSQL truncates longer names with only a notice. */
export const maxNameBytes = 63;

const utf8 = new TextEncoder();

/** Whether a name is longer than PostgreSQL keeps, counted in UTF-8 bytes. */
export const nameTooLong = (name: string): boolean => utf8.encode(name).length > maxNameBytes;

/** Schema names PostgreSQL reserves for system schemas (`pg_…`) and `information_schema`. */
export const reservedNamespaceName = (name: string): boolean =>
  name.startsWith("pg_") || name === "information_schema";

/** Whether a namespace exists in every database (`public`): no `CREATE SCHEMA` is written. */
export const isPredefined = (namespace: DatabaseNamespace): boolean =>
  predefinedNamespaces.includes(namespace.name) || namespace.options?.[predefinedOption] === true;

/** The identity a `tableKey` names. */
export const identityOfKey = (key: string): TableIdentity => {
  const [catalog, schema, name] = JSON.parse(key) as [string | null, string | null, string];
  return {
    ...(catalog === null ? {} : { catalog }),
    ...(schema === null ? {} : { schema }),
    name,
  };
};
