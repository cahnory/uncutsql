import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError } from "@uncutsql/core";

import type { Statement } from "./codecs/schema.ts";
import { toDatabaseSchema } from "./database.ts";
import { schema } from "./grammar.ts";
import { encodeMigration } from "./migration/encode.ts";
import { lowerMigration } from "./migration/lower.ts";
import type { MigrationPlan, MigrationPlanError } from "./migration/plan.ts";
import { trivia } from "./tokens.ts";

/** The schema document with trivia: comments and whitespace between statements round-trip. */
const schemaDocument = document(schema, trivia);

/**
 * The MySQL dialect record of ADR 0010 Decision 6. Combined documents keep source order, which
 * `CREATE DATABASE` relies on. It has no `emptyDatabaseSchema` (core's empty baseline holds no
 * namespace, like an empty MySQL model) and no `resolveSemanticSchema`.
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
  name: "mysql",
  parse: schemaDocument.decode,
  supportsDropGuards: true,
  toDatabaseSchema,
};
