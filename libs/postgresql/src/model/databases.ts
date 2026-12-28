// Database references (ADR 0074 Decision 8, planner decision D5): the one resolver every database a
// statement names goes through.

/** The databases every cluster has. */
const clusterDatabases: ReadonlySet<string> = new Set(["postgres", "template0", "template1"]);

/** The databases that exist where a statement runs, besides those every cluster has. */
export interface DatabaseScope {
  /** The databases of `environment.databases` at the statement. */
  readonly environment: readonly { readonly name: string }[];
  /** The external databases declared so far, and those the environment seeds. */
  readonly externals: readonly { readonly name: string }[];
  /** The names a statement dropped or renamed away, which no longer name the two above. */
  readonly removed: ReadonlySet<string>;
}

/** The databases that exist at a statement, from the cluster state of replay. */
export const clusterDatabaseScope = (
  cluster: {
    readonly databases: ReadonlyMap<string, unknown>;
    readonly removedDatabases: ReadonlySet<string>;
  },
  externals: DatabaseScope["externals"],
): DatabaseScope => ({
  environment: [...cluster.databases.keys()].map((name) => ({ name })),
  externals,
  removed: cluster.removedDatabases,
});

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
  { environment, externals, removed }: DatabaseScope,
): DatabaseResolution => {
  if (!removed.has(name)) {
    if (clusterDatabases.has(name)) {
      return { kind: "cluster" };
    }
    if (externals.some((item) => item.name === name)) {
      return { kind: "external" };
    }
  }
  return environment.some((item) => item.name === name)
    ? { kind: "environment" }
    : { code: "UndeclaredDatabase", message: `${verb}: database "${name}" does not exist` };
};

/**
 * Whether the definition is that of a database replay created: only those keep their attributes and
 * settings (planner decision E1).
 */
export const isCreatedDatabase = <T extends { readonly [key: string]: unknown }>(
  definition: T | undefined,
): definition is T => definition?.["postgresql:isTemplate"] !== undefined;
