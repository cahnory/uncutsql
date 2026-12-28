// `SET CONSTRAINTS` (ADR 0075 Decision 3.6, planner decision T10): the names resolve to what
// PostgreSQL finds in `pg_constraint`, as `AfterTriggerSetState` looks them up. It has no effect
// on the structure or the data.
import type { DatabaseDomain, DatabaseTable, DatabaseTrigger, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { SetConstraints } from "../codecs/transaction.ts";
import { namedConstraints } from "../migration/names.ts";
import { domainConstraintNames } from "./domains.ts";
import { defaultNamespace } from "./identity.ts";
import { temporarySchema } from "./temporary-tables.ts";

/** What holds constraints. */
export interface ConstraintHolders {
  readonly domains: Iterable<DatabaseDomain>;
  readonly externalTables: Iterable<DatabaseTable>;
  readonly hasSchema: (name: string) => boolean;
  /** The schemas a name written without one is searched in, in order. */
  readonly searchPath: readonly string[];
  /** Managed tables. */
  readonly tables: Iterable<DatabaseTable>;
  readonly temporaryTables: Iterable<DatabaseTable>;
  readonly triggers: Iterable<DatabaseTrigger>;
}

/** A name `SET CONSTRAINTS` does not accept. */
export interface ConstraintProblem {
  readonly code: "UndeclaredConstraint" | "UndeclaredNamespace" | "WrongObjectKind";
  readonly identity: TableIdentity;
  readonly message: string;
}

interface Found {
  readonly deferrable: boolean;
  readonly name: string;
  readonly schema: string;
}

const found = ({
  domains,
  externalTables,
  tables,
  temporaryTables,
  triggers,
}: ConstraintHolders): readonly Found[] => {
  // An external declaration cannot state deferrability: unknown, so never refused.
  const ofTable = (table: DatabaseTable, schema: string, unknown = false): readonly Found[] =>
    namedConstraints(table).map(({ constraint, name }) => ({
      deferrable:
        unknown ||
        constraint?.properties["deferrable"] === true ||
        constraint?.properties["initially"] === "DEFERRED",
      name,
      schema,
    }));
  return [
    ...[...temporaryTables].flatMap((table) => ofTable(table, temporarySchema)),
    ...[...tables].flatMap((table) => ofTable(table, table.identity.schema!)),
    ...[...externalTables].flatMap((table) => ofTable(table, table.identity.schema!, true)),
    ...[...triggers].flatMap(({ definition, name, target }) => {
      const constraint = isRecord(definition) ? definition["constraint"] : undefined;
      return isRecord(constraint)
        ? [{ deferrable: constraint["deferrable"] === true, name, schema: target.schema! }]
        : [];
    }),
    // A domain's constraints are never deferrable.
    ...[...domains].flatMap((domain) =>
      domainConstraintNames(domain).map((name) => ({
        deferrable: false,
        name,
        schema: domain.identity.schema!,
      })),
    ),
  ];
};

/** The first name PostgreSQL refuses, if any; `ALL` checks nothing. */
export const constraintProblem = (
  statement: SetConstraints,
  holders: ConstraintHolders,
): ConstraintProblem | undefined => {
  if (statement.constraints === "ALL") {
    return undefined;
  }
  const constraints = found(holders);
  for (const { name, schema } of statement.constraints) {
    const identity = { name, schema: schema ?? defaultNamespace };
    if (schema !== undefined && schema !== temporarySchema && !holders.hasSchema(schema)) {
      return {
        code: "UndeclaredNamespace",
        identity,
        message: `schema "${schema}" does not exist`,
      };
    }
    // The first schema of the search path that has the name wins.
    const matches = (schema === undefined ? holders.searchPath : [schema])
      .map((searched) =>
        constraints.filter((item) => item.schema === searched && item.name === name),
      )
      .find((items) => items.length > 0);
    if (matches === undefined) {
      return {
        code: "UndeclaredConstraint",
        identity,
        message: `constraint "${name}" does not exist`,
      };
    }
    if (statement.mode === "DEFERRED" && matches.some((item) => !item.deferrable)) {
      return {
        code: "WrongObjectKind",
        identity,
        message: `constraint "${name}" is not deferrable`,
      };
    }
  }
  return undefined;
};
