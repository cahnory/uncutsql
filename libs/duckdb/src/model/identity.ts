import type { DatabaseNamespace, TableIdentity } from "@uncutsql/core";

import { foldKey } from "./names.ts";

/*
 * Model identities of ADR 0013 Decision 6. A DuckDB schema is the `schema` of an identity and a
 * namespace `{ name }`; `catalog` is always omitted, since the catalog is the database file the
 * migration targets. Identity fields are folded keys; `name` fields keep the declared spelling.
 */

/** The namespace of unqualified names, which every database has. */
export const defaultNamespace = "main";

/** The schema of temporary tables, which no statement declares. */
export const temporaryNamespace = "temp";

/** The option that marks `main`: no `CREATE SCHEMA` is written for it. */
export const predefinedOption = "duckdb:predefined";

/** Schema names a schema document cannot create: `main` and DuckDB's internal schemas. */
export const reservedNamespaces: readonly string[] = Object.freeze([
  defaultNamespace,
  "temp",
  "system",
  "pg_catalog",
  "information_schema",
]);

/** The identity of a table: an unqualified name resolves to `main`. Both fields are keys. */
export const relationIdentity = (schema: string | undefined, name: string): TableIdentity => ({
  name: foldKey(name),
  schema: foldKey(schema ?? defaultNamespace),
});

/** The model of a namespace, `main` or declared by `CREATE SCHEMA`. */
export const namespaceModel = (name: string): DatabaseNamespace => {
  const key = foldKey(name);
  return {
    identity: { name: key },
    name,
    options: key === defaultNamespace ? { [predefinedOption]: true } : {},
  };
};

/** A label for messages: `schema.name`, in declared spellings when known. */
export const relationLabel = (schema: string, name: string): string => `${schema}.${name}`;
