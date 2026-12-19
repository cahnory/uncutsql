import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError } from "@uncutsql/core";

import type { Statement } from "./codecs/schema.ts";
import { normalizeSchema, toDatabaseSchema } from "./database.ts";
import { combineDocuments } from "./documents.ts";
import { schema } from "./grammar.ts";
import { encodeMigration } from "./migration/encode.ts";
import { lowerMigration } from "./migration/lower.ts";
import type { MigrationPlan, MigrationPlanError } from "./migration/plan.ts";
import { schemaDependencies } from "./schema-dependencies.ts";
import { resolveSemanticSchema } from "./semantic/schema.ts";
import { trivia } from "./tokens.ts";

/** The schema document with trivia: comments and whitespace between statements round-trip. */
const schemaDocument = document(schema, trivia);

/**
 * The MySQL dialect record of ADR 0010 Decision 6 and ADR 0011 Decision 5. Combined documents keep
 * source order, which `CREATE DATABASE` relies on. It has no `emptyDatabaseSchema` (core's empty
 * baseline holds no namespace, like an empty MySQL model). `resolveSemanticSchema` is the ADR 0011
 * resolver, required as in the PostgreSQL record.
 */
export const dialect: Dialect<
  readonly Statement[],
  MigrationPlan,
  ParseError | EncodeError | SchemaDiffError | MigrationPlanError
> & { readonly resolveSemanticSchema: typeof resolveSemanticSchema } = {
  // The concatenation, which keeps the document boundaries for the diagnostics.
  combineSchemas: combineDocuments,
  encodeMigration,
  // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
  experimental: true,
  format: schemaDocument.encode,
  lowerMigration,
  name: "mysql",
  normalizeSchema,
  parse: schemaDocument.decode,
  resolveSemanticSchema,
  schemaDependencies,
  supportsDropGuards: true,
  toDatabaseSchema,
};
