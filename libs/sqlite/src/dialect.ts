import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError } from "@uncutsql/core";

import { toDatabaseSchema } from "./database.ts";
import { combineDocuments } from "./documents.ts";
import { encodeMigration, lowerMigration } from "./migration.ts";
import type { MigrationPlan, MigrationPlanError } from "./migration.ts";
import { schema } from "./schema.ts";
import type { Statement } from "./schema.ts";
import { resolveSemanticSchema } from "./semantic-schema.ts";

export const dialect: Dialect<
  readonly Statement[],
  MigrationPlan,
  ParseError | EncodeError | SchemaDiffError | MigrationPlanError,
  never,
  never
> & { readonly resolveSemanticSchema: typeof resolveSemanticSchema } = {
  // The concatenation, which keeps the document boundaries for the diagnostics.
  combineSchemas: combineDocuments,
  encodeMigration,
  format: schema.encode,
  lowerMigration,
  name: "sqlite",
  parse: schema.decode,
  resolveSemanticSchema,
  supportsDropGuards: true,
  toDatabaseSchema,
};
