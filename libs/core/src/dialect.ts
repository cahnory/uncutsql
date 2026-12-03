import type { Effect } from "effect";

import type { DiffDiagnostic } from "./diff.ts";
import type { DatabaseMigration } from "./migration.ts";
import type { DatabaseExternals, DatabaseSchema } from "./model.ts";
import type { SemanticSchemaResolution } from "./semantic.ts";

/** Dialect capabilities. The caller owns comparison and logical planning. */
export interface Dialect<
  Ast,
  PhysicalPlan,
  E extends Error = Error,
  R = never,
  SemanticError extends Error = E,
  SemanticServices = R,
> {
  /** Combine independently parsed schema documents in source order. */
  readonly combineSchemas?: (parts: readonly Ast[]) => Ast;
  /** The model of an empty database, used as the migration baseline before the first migration. Defaults to `{ tables: [] }`. */
  readonly emptyDatabaseSchema?: DatabaseSchema;
  readonly encodeMigration: (plan: PhysicalPlan) => Effect.Effect<string, E, R>;
  readonly format: (ast: Ast) => Effect.Effect<string, E, R>;
  readonly lowerMigration: (
    migration: DatabaseMigration,
    before: DatabaseSchema,
    after: DatabaseSchema,
  ) => Effect.Effect<PhysicalPlan, E, R>;
  readonly name: string;
  /**
   * The normal form used to compare structures (`diffStructures`). It folds only distinctions
   * the engine does not store: the column or table form of a constraint, an omitted constraint
   * name versus the name the engine derives, and constraint order. Identity when absent.
   */
  readonly normalizeSchema?: (schema: DatabaseSchema) => Effect.Effect<DatabaseSchema, E, R>;
  readonly parse: (source: string) => Effect.Effect<Ast, E, R>;
  /** Derive semantic facts from a structural schema, including decoded snapshots. */
  readonly resolveSemanticSchema?: (
    schema: DatabaseSchema,
  ) => Effect.Effect<SemanticSchemaResolution, SemanticError, SemanticServices>;
  /**
   * When `true`, `lowerMigration` turns every `DatabaseMigration.dropGuards` entry into a check
   * that runs before any other statement of the migration. If the table has a row, or the column
   * has a non-NULL value, the check fails and the migration is not applied. When absent or
   * `false`, a migration with guards is refused before lowering.
   */
  readonly supportsDropGuards?: boolean;
  /**
   * When `true`, `toDatabaseSchema` honors `options.externals`: externals declared elsewhere count
   * as declared before the first statement, one is hidden while the structure manages it, and
   * none causes a diagnostic by existing (ADR 0036 amendment A2). When absent or `false`, the
   * options are ignored.
   */
  readonly supportsExternals?: boolean;
  /**
   * When `true`, a project may list the schemas it manages (ADR 0024 Decision 1). When absent or
   * `false`, the caller refuses such a list by name.
   */
  readonly supportsManagedSchemas?: boolean;
  readonly toDatabaseSchema: (
    ast: Ast,
    side?: DiffDiagnostic["side"],
    options?: { readonly externals?: DatabaseExternals },
  ) => Effect.Effect<DatabaseSchema, E, R>;
}
