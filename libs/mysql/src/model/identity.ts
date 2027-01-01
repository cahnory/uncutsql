import type { DatabaseNamespace, SchemaValue, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CharsetPair } from "./charsets.ts";

/*
 * Model identities of ADR 0009 Decision 6. A MySQL database is the `schema` of an identity and a
 * namespace `{ name }`; `catalog` is always omitted. An unqualified object has no `schema`: it
 * lives in the database the migration targets, which the document does not name.
 */

/** The option keys of a database's or table's resolved default charset and collation. */
export const charsetOption = "mysql:charset";
export const collationOption = "mysql:collation";

/** The identity of a table or view, qualified by its database when one is written. */
export const relationIdentity = (database: string | undefined, name: string): TableIdentity =>
  database === undefined ? { name } : { name, schema: database };

/**
 * The identity of a table or view model that the writers accept: no catalog, an optional string
 * database and a name equal to the object's name.
 */
export const modelIdentity = (object: unknown): TableIdentity | undefined => {
  if (!isRecord(object) || !isRecord(object["identity"])) {
    return undefined;
  }
  const { catalog, name, schema } = object["identity"];
  return catalog === undefined &&
    (schema === undefined || typeof schema === "string") &&
    typeof name === "string" &&
    name === object["name"]
    ? relationIdentity(schema, name)
    : undefined;
};

/** The charset options of a resolved pair: both keys, or none. */
export const charsetOptions = (
  pair: CharsetPair | undefined,
): { readonly [key: string]: SchemaValue } =>
  pair === undefined ? {} : { [charsetOption]: pair.charset, [collationOption]: pair.collation };

/** The model of a database declared by `CREATE DATABASE`. */
export const namespaceModel = (name: string, pair: CharsetPair | undefined): DatabaseNamespace => ({
  identity: { name },
  name,
  options: charsetOptions(pair),
});

/** A label of a relation for messages: `db.name` or `name`. */
export const relationLabel = (identity: TableIdentity): string =>
  identity.schema === undefined ? identity.name : `${identity.schema}.${identity.name}`;
