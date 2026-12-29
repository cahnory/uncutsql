import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError, StatementEditError } from "@uncutsql/core";
import { dialect as sqlite } from "@uncutsql/sqlite";
import type { MigrationPlan, MigrationPlanError, Statement } from "@uncutsql/sqlite";

import type { D1PlanError } from "./diagnostics.ts";
import { encodeMigration, lowerMigration } from "./lowering.ts";

// D1 carries no statements (ADR 0050).
const { carryStatements: _, ...inherited } = sqlite;

/**
 * The Cloudflare D1 dialect record (ADR 0016 Decision 1): SQLite's parser, formatter, model and
 * semantic resolver, with SQLite's lowering under D1's profile and D1's diagnostics. Its name is
 * `"d1"`, so a script without an envelope never reaches the `"sqlite"` driver.
 */
export const dialect: Dialect<
  readonly Statement[],
  MigrationPlan,
  | ParseError
  | EncodeError
  | SchemaDiffError
  | MigrationPlanError
  | StatementEditError
  | D1PlanError,
  never,
  never
> & { readonly resolveSemanticSchema: typeof sqlite.resolveSemanticSchema } = {
  // `parse`, `format`, `combineSchemas`, `toDatabaseSchema`, `toDataFlow` and
  // `resolveSemanticSchema`.
  ...inherited,
  encodeMigration,
  // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
  experimental: true,
  lowerMigration,
  name: "d1",
  // Not inherited from SQLite: D1's driver is not proven with data statements (ADR 0065
  // Decision 5).
  supportsDataStatements: false,
  supportsDropGuards: true,
};
