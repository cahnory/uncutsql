import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError } from "@uncutsql/core";

import type { Statement } from "./codecs/schema.ts";
import { toDatabaseSchema } from "./database.ts";
import { schema } from "./grammar.ts";
import { encodeMigration } from "./migration/encode.ts";
import { lowerMigration } from "./migration/lower.ts";
import type { MigrationPlan, MigrationPlanError } from "./migration/plan.ts";
import { defaultNamespace, namespaceModel } from "./model/identity.ts";
import { trivia } from "./tokens.ts";

/** The schema document with trivia: comments and whitespace between statements round-trip. */
const schemaDocument = document(schema, trivia);

/**
 * The PostgreSQL dialect record of ADR 0004 Decision 6. Combined documents keep source order,
 * which namespace declaration relies on. Semantic resolution is DIA-06.
 */
export const dialect: Dialect<
  readonly Statement[],
  MigrationPlan,
  ParseError | EncodeError | SchemaDiffError | MigrationPlanError
> = {
  combineSchemas: (parts) => parts.flat(),
  // An empty PostgreSQL database holds only its predefined namespace.
  emptyDatabaseSchema: { namespaces: [namespaceModel(defaultNamespace)], tables: [] },
  encodeMigration,
  format: schemaDocument.encode,
  lowerMigration,
  name: "postgresql",
  parse: schemaDocument.decode,
  supportsDropGuards: true,
  toDatabaseSchema,
};
