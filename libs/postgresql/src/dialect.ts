import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError, StatementEditError } from "@uncutsql/core";

import type { Statement } from "./codecs/schema.ts";
import { replayAfter, toDatabaseSchema, toDataFlow } from "./database.ts";
import { combineDocuments } from "./documents.ts";
import { carryStatements, editStatements } from "./edit-statements.ts";
import { fitGuard } from "./fit-guard.ts";
import { schema } from "./grammar.ts";
import { encodeMigration } from "./migration/encode.ts";
import { lowerMigration } from "./migration/lower.ts";
import type { MigrationPlan, MigrationPlanError } from "./migration/plan.ts";
import { typeChange } from "./migration/type-change.ts";
import { defaultExtension } from "./model/extensions/declarations.ts";
import { defaultNamespace, namespaceModel } from "./model/identity.ts";
import { normalizeSchema } from "./model/normal-form.ts";
import { schemaDependencies } from "./schema-dependencies.ts";
import { resolveSemanticSchema } from "./semantic/schema.ts";
import { trivia } from "./tokens.ts";

/** The schema document with trivia: comments and whitespace between statements round-trip. */
const schemaDocument = document(schema, trivia);

/**
 * The PostgreSQL dialect record of ADR 0004 Decision 6. Combined documents keep source order,
 * which namespace declaration relies on. `resolveSemanticSchema` is the ADR 0005 resolver, required
 * as in the SQLite record.
 */
export const dialect: Dialect<
  readonly Statement[],
  MigrationPlan,
  ParseError | EncodeError | SchemaDiffError | MigrationPlanError | StatementEditError
> & {
  readonly resolveSemanticSchema: typeof resolveSemanticSchema;
  readonly typeChange: typeof typeChange;
} = {
  carryStatements,
  // The concatenation, which keeps the document boundaries for the diagnostics.
  combineSchemas: combineDocuments,
  editStatements,
  // An empty PostgreSQL database holds only its predefined namespace and extension.
  emptyDatabaseSchema: {
    extensions: [defaultExtension],
    namespaces: [namespaceModel(defaultNamespace)],
    tables: [],
  },
  encodeMigration,
  fitGuard,
  format: schemaDocument.encode,
  lowerMigration,
  // The predefined namespace every PostgreSQL database has, managed without a schema file.
  managedSchemaRules: { noun: "Schema", predefined: ["public"] },
  name: "postgresql",
  normalizeSchema,
  parse: schemaDocument.decode,
  replayAfter,
  resolveSemanticSchema,
  schemaDependencies,
  supportsDropGuards: true,
  supportsExternals: true,
  supportsManagedSchemas: true,
  toDatabaseSchema,
  toDataFlow,
  typeChange,
};
