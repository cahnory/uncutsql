import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError } from "@uncutsql/core";
import type { MigrationPlan, MigrationPlanError, Statement } from "@uncutsql/mysql";

import { schema } from "./grammar.ts";
import { encodeMigration, lowerMigration } from "./lowering.ts";
import { toDatabaseSchema } from "./model.ts";
import { trivia } from "./tokens.ts";

/** The schema document with MariaDB's trivia. */
const schemaDocument = document(schema, trivia);

/**
 * The MariaDB dialect record (ADR 0012 slice 7). Like MySQL's, combined documents keep source
 * order and there is no `emptyDatabaseSchema`. There is no `resolveSemanticSchema` (ADR 0012
 * Decision 6), so codegen does not take MariaDB yet.
 */
export const dialect: Dialect<
  readonly Statement[],
  MigrationPlan,
  ParseError | EncodeError | SchemaDiffError | MigrationPlanError
> = {
  combineSchemas: (parts) => parts.flat(),
  encodeMigration,
  format: schemaDocument.encode,
  lowerMigration,
  name: "mariadb",
  parse: schemaDocument.decode,
  supportsDropGuards: true,
  toDatabaseSchema,
};
