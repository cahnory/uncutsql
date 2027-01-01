import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError, StatementEditError } from "@uncutsql/core";

import type { Statement } from "./codecs/schema.ts";
import { normalizeSchema, toDatabaseSchema, toDataFlow } from "./database.ts";
import { combineDocuments } from "./documents.ts";
import { carryStatements, editStatements } from "./edit-statements.ts";
import { fitGuard } from "./fit-guard.ts";
import { schema } from "./grammar.ts";
import { encodeMigration } from "./migration/encode.ts";
import { lowerMigration } from "./migration/lower.ts";
import type { MigrationPlan, MigrationPlanError } from "./migration/plan.ts";
import { typeChange } from "./migration/type-change.ts";
import { schemaDependencies } from "./schema-dependencies.ts";
import { resolveSemanticSchema } from "./semantic/schema.ts";
import { trivia } from "./tokens.ts";

/** The schema document with trivia: comments and whitespace between statements round-trip. */
const schemaDocument = document(schema, trivia);

/**
 * The MySQL dialect record of ADR 0010 Decision 6 and ADR 0011 Decision 5. Combined documents keep
 * source order, which `CREATE DATABASE` relies on. It has no `emptyDatabaseSchema` (core's empty
 * baseline holds no namespace, like an empty MySQL model). `resolveSemanticSchema` is the ADR 0011
 * resolver, required as in the PostgreSQL record. `editStatements` and `carryStatements` follow
 * ADR 0065 Decision 2.3 (ADR 0037 Decision 3, ADR 0050 Decision 1).
 */
export const dialect: Dialect<
  readonly Statement[],
  MigrationPlan,
  ParseError | EncodeError | SchemaDiffError | MigrationPlanError | StatementEditError
> & { readonly resolveSemanticSchema: typeof resolveSemanticSchema } = {
  carryStatements,
  // The concatenation, which keeps the document boundaries for the diagnostics.
  combineSchemas: combineDocuments,
  editStatements,
  encodeMigration,
  // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
  experimental: true,
  fitGuard,
  format: schemaDocument.encode,
  lowerMigration,
  managedSchemaRules: { noun: "Database", predefined: [] },
  name: "mysql",
  normalizeSchema,
  parse: schemaDocument.decode,
  resolveSemanticSchema,
  schemaDependencies,
  supportsDataStatements: true,
  supportsDropGuards: true,
  // The dialect reports the external tables its migrations rely on, so the
  // CLI derives each migration's reliance, verify seeds the replay from the schema declarations,
  // and rebase replays external references (ADR 0036 amendment A2, ADR 0038 Decision 1).
  supportsExternals: true,
  toDatabaseSchema,
  toDataFlow,
  typeChange,
};
