// Database references (ADR 0074 Decision 8, planner decision D5): the one resolver every database a
// statement names goes through.

/** The databases every cluster has. */
const clusterDatabases: ReadonlySet<string> = new Set(["postgres", "template0", "template1"]);

/** The databases that exist where a statement runs, besides those every cluster has. */
export interface DatabaseScope {
  /** The databases of `environment.databases` at the statement (none until PGP-04). */
  readonly environment: readonly { readonly name: string }[];
  /** The external databases declared so far, and those the environment seeds. */
  readonly externals: readonly { readonly name: string }[];
}

export type DatabaseResolution =
  | { readonly kind: "cluster" | "environment" | "external" }
  | { readonly code: "UndeclaredDatabase"; readonly message: string };

/**
 * Resolves the database `name`: the cluster's own, then the external databases, then the
 * environment; otherwise `UndeclaredDatabase`, `<verb>: database "x" does not exist` (3D000).
 */
export const resolveDatabase = (
  name: string,
  verb: string,
  { environment, externals }: DatabaseScope,
): DatabaseResolution => {
  if (clusterDatabases.has(name)) {
    return { kind: "cluster" };
  }
  if (externals.some((item) => item.name === name)) {
    return { kind: "external" };
  }
  return environment.some((item) => item.name === name)
    ? { kind: "environment" }
    : { code: "UndeclaredDatabase", message: `${verb}: database "${name}" does not exist` };
};
