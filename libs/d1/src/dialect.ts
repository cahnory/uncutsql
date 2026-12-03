import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError, StatementEditError } from "@uncutsql/core";
import { dialect as sqlite } from "@uncutsql/sqlite";
import type { MigrationPlan, MigrationPlanError, Statement } from "@uncutsql/sqlite";

import type { D1PlanError } from "./diagnostics.ts";
import { encodeMigration, lowerMigration } from "./lowering.ts";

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
  // `parse`, `format`, `combineSchemas`, `toDatabaseSchema` and `resolveSemanticSchema`.
  ...sqlite,
  encodeMigration,
  lowerMigration,
  name: "d1",
  supportsDropGuards: true,
};
