import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError } from "@uncutsql/core";
import { dialect as mysql } from "@uncutsql/mysql";
import type { MigrationPlan, MigrationPlanError, Statement } from "@uncutsql/mysql";

import { schema } from "./grammar.ts";
import { encodeMigration, lowerMigration } from "./lowering.ts";
import { normalizeSchema, toDatabaseSchema } from "./model.ts";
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
  // MySQL's, so the shared model reads the document boundaries.
  combineSchemas: mysql.combineSchemas!,
  encodeMigration,
  // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
  experimental: true,
  format: schemaDocument.encode,
  lowerMigration,
  name: "mariadb",
  normalizeSchema,
  parse: schemaDocument.decode,
  supportsDropGuards: true,
  toDatabaseSchema,
};
