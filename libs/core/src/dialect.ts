import { Data } from "effect";
import type { Effect } from "effect";

import type { DataFlow, StatementFlow } from "./data-flow.ts";
import type { AttributeRenames, DiffDiagnostic, EnumRenames } from "./diff.ts";
import type { DatabaseMigration } from "./migration.ts";
import type {
  DatabaseColumn,
  DatabaseExternals,
  DatabaseSchema,
  DatabaseTable,
  DatabaseType,
  DatabaseVirtualTable,
  SchemaValue,
  TableIdentity,
} from "./model.ts";
import type { SemanticSchemaResolution } from "./semantic.ts";
import type { ColumnDomain, ValueDomain } from "./value-domain.ts";

/** One change of one statement of a source (ADR 0037 Decision 3). */
export type StatementEdit =
  | {
      readonly action: "skip";
      /** 0-based index of the statement in the source, as `DiffDiagnostic.statement`. */
      readonly statement: number;
    }
  | {
      readonly action: "retarget";
      /** The `Undeclared<Kind>` failure of the statement, as `toDatabaseSchema` reported it. */
      readonly diagnostic: DiffDiagnostic;
      readonly statement: number;
      /** The name of an existing object of the same kind and owner, written as the dialect's SQL. */
      readonly target: string;
    };

export class StatementEditError extends Data.TaggedError("StatementEditError")<{
  readonly message: string;
  readonly reason: "DuplicateEdit" | "InvalidTarget" | "OutOfRange" | "UnsupportedRetarget";
  /** The index the refused edit gave. */
  readonly statement: number;
}> {}

/** The statements of one migration file that `Dialect.carryStatements` takes (ADR 0050). */
export interface CarriedSource {
  /** The text of one migration file. */
  readonly source: string;
  /** 0-based indexes of the statements in `source`, numbered as `StatementEdit.statement`. */
  readonly statements: readonly number[];
}

/**
 * A carried statement that takes the place of a regenerated one (ADR 0050 encoding i). Both
 * indexes are 0-based and numbered as `StatementEdit.statement`.
 */
export interface InPlaceCarry {
  /** The regenerated statement in `up`. */
  readonly replaces: number;
  /** The text of one migration file. */
  readonly source: string;
  /** The carried statement in `source`. */
  readonly statement: number;
}

/**
 * What a statement resolved against externals (ADR 0038 Decision 1), told to the
 * `onExternalUse` option of `Dialect.toDatabaseSchema`.
 */
export interface ExternalUse {
  /** Index of the document in a combined schema, as in `DiffDiagnostic`. */
  readonly document?: number;
  /** The part used: a table with only the used columns and keys, a function, an enum or an extension. */
  readonly externals: DatabaseExternals;
  readonly statement: number;
}

/**
 * The tables and columns a data statement reads or writes, or "every table" when a name of the
 * statement does not resolve (ADR 0046 Decision 1.4).
 */
export type DataStatementSet =
  | "every table"
  | {
      readonly columns: readonly { readonly column: string; readonly table: TableIdentity }[];
      readonly tables: readonly TableIdentity[];
    };

/** One data-modifying part of a data statement, as `DataStatementUse` describes the statement. */
export interface DataStatementPart {
  readonly kind: "delete" | "insert" | "truncate" | "update";
  readonly overwrites: "every column" | readonly string[];
  readonly target?: TableIdentity;
}

/**
 * One data statement of a replay (ADR 0046 Decision 1.4), told to the `onDataStatement` option of
 * `Dialect.toDatabaseSchema`.
 */
export interface DataStatementUse {
  /** The encoding of the statement's `WHERE` condition; absent without one. Used for wording only. */
  readonly condition?: string;
  /** Index of the document in a combined schema, as in `DiffDiagnostic`. */
  readonly document?: number;
  readonly kind: "delete" | "insert" | "lock" | "query" | "truncate" | "update";
  /**
   * The target's columns whose existing values the statement may replace: "every column" for a
   * write that replaces rows or does not resolve, `[]` when it replaces none.
   */
  readonly overwrites: "every column" | readonly string[];
  /**
   * The writes of the statement's data-modifying parts other than the statement itself (the
   * `INSERT`, `UPDATE`, `DELETE` or `MERGE` of a `WITH`), in order. Each asks its own finalize
   * question; `kind`, `target` and `overwrites` stay the statement's.
   */
  readonly parts?: readonly DataStatementPart[];
  /** The dialect codec's encoding of the parsed statement: what core hashes. */
  readonly print: string;
  readonly reads: DataStatementSet;
  readonly statement: number;
  /** The written table; absent for `query` and `lock`. */
  readonly target?: TableIdentity;
  /** Includes deleted and truncated tables. */
  readonly writes: DataStatementSet;
}

export type TypeChangeClassification = "lossless" | "may_lose" | "may_fail" | "both";
export type TypeChangeLiteral = SchemaValue;

interface TypeChangeSide {
  readonly column: DatabaseColumn;
  readonly schema: DatabaseSchema;
  readonly table: DatabaseTable;
}

export interface TypeChange {
  readonly after: TypeChangeSide;
  /** Accepted attribute renames of composite types (ADR 0057 Decision 6.2). Absent means none. */
  readonly attributeRenames?: AttributeRenames;
  readonly before: TypeChangeSide;
  /** Accepted enum and label renames before this conversion. Absent means no rename. */
  readonly enumRenames?: EnumRenames;
  /** Accepted renames of types of the `types` list, key before → identity after. */
  readonly typeRenames?: ReadonlyMap<string, TableIdentity>;
}

/** An answer to the data question of a virtual table (ADR 0077, Decisions recorded at SQV-07 A). */
export type VirtualTableAnswer = "copy" | "drop" | "drop_if_empty" | "migrate" | "rebuild";

/** What the dialect knows of its modules: core reads neither a `module` nor a `definition`. */
export interface VirtualTableSupport {
  /**
   * The answers the question offers for a removed table, or for `before` recreated as `after`.
   * Empty: the table holds no rows of its own, so there is no question and no guard.
   */
  readonly answers: (
    before: DatabaseVirtualTable,
    after?: DatabaseVirtualTable,
  ) => readonly VirtualTableAnswer[];
  /**
   * The kept virtual tables with an equal definition that must still be dropped and created
   * again (decision C).
   */
  readonly recreated: (before: DatabaseSchema, after: DatabaseSchema) => readonly TableIdentity[];
  /** Whether the table's module supports `RENAME TO`. */
  readonly renames: (table: DatabaseVirtualTable) => boolean;
}

/** Pure, synchronous operations that describe the dialect's value conversion. */
export interface TypeChangeSupport {
  /** Returns undefined when there is no conversion to classify. */
  readonly classify: (change: TypeChange) => TypeChangeClassification | undefined;
  /**
   * The `Convert.kind` of the conversion the dialect's generated migrations write: `explicit` when
   * they cast, `implicit` when they leave it to the engine. Only asked of a change `classify` knows.
   */
  readonly conversionKind: (change: TypeChange) => "explicit" | "implicit";
  readonly displayTypes: (change: TypeChange) => { source: string; target: string };
  /**
   * Whether the table holds no data of the database's own (a PostgreSQL foreign table): dropping,
   * recreating, or retyping a column of it asks no loss or fit question.
   */
  readonly holdsNoData?: (table: DatabaseTable) => boolean;
  /**
   * The attribute names of a composite type, in order; undefined for any other type. Core never
   * reads a type's `definition`; it asks the attribute-rename question from these (ADR 0057
   * Decision 6.2).
   */
  readonly typeAttributes?: (type: DatabaseType) => readonly string[] | undefined;
  /** Whether the column holds a value of the type, directly or inside another type. */
  readonly usesType?: (
    column: DatabaseColumn,
    type: DatabaseType,
    schema: DatabaseSchema,
  ) => boolean;
  /** Returns undefined when the literal fits, or the reason it is refused. */
  readonly validateFallback: (change: TypeChange, literal: TypeChangeLiteral) => string | undefined;
  /** Absent: a virtual table is offered `drop`, `drop_if_empty` and `migrate`, and never renamed. */
  readonly virtualTables?: VirtualTableSupport;
}

/** One authored assignment whose value may not fit its column (ADR 0049 Decision 2). */
export interface FitGuardRequest {
  readonly column: string;
  /** The target as at the statement, when the dialect's flow states it. */
  readonly model?: DatabaseTable;
  /** Why the value may not fit. */
  readonly reason: string;
  readonly rows: DataFlow["rows"];
  /** Whether a guard may read every row of the target (`all`) or cannot tell the written ones. */
  readonly select: "all" | "none";
  readonly source: ValueDomain;
  readonly table: TableIdentity;
  readonly target: ColumnDomain;
  readonly write: DataFlow["write"];
}

export type FitGuardAnswer =
  /** Statements that abort when the stored value shows the misfit. */
  | { readonly _tag: "Guard"; readonly statements: readonly string[] }
  /** The engine keeps the value or fails loudly. */
  | { readonly _tag: "NoGuardNeeded" }
  /** The engine may alter the value without a trace; `coercion` says how. */
  | { readonly _tag: "NoGuardPossible"; readonly coercion: string };

/** A name a schema document declares or needs; `kind` is the dialect's name space. */
export interface SchemaKey {
  /** Folded identity: `tableKey` for a relation or type, the schema name for a schema. */
  readonly key: string;
  /** PostgreSQL: `relation`, `type`, `schema`, `transform`. */
  readonly kind: string;
}

/** What one statement resolves at replay time and another document may declare. */
export interface SchemaNeed {
  readonly key: SchemaKey;
  /** For messages, for example `table public.base_log`. */
  readonly label: string;
  /** 0-based index of the statement in its document, as `DiffDiagnostic.statement`. */
  readonly statement: number;
}

/** What one document declares and needs, for ordering the documents of a schema directory. */
export interface DocumentDependencies {
  readonly declares: readonly SchemaKey[];
  readonly needs: readonly SchemaNeed[];
}

/**
 * The managed-scope rules of a dialect (ADR 0024 Decision 1), declared as
 * `Dialect.managedSchemaRules` and honored by `checkManagedScope` and by the CLI's post-load
 * validation of an explicit `managedSchemas` list.
 */
export interface ManagedSchemaRules {
  /** The noun of the scope diagnostics and of the post-load list validation. Defaults to `"Schema"`. */
  readonly noun?: "Schema" | "Database";
  /**
   * Catalog names that exist and are managed without a schema file creating them: exempt from
   * the `ManagedSchemaNotCreated` diagnostic, and required in an explicit `managedSchemas` list.
   * Defaults to `["public"]`. A dialect whose always-managed database has no static catalog name
   * (MySQL's connection database) declares `[]`.
   */
  readonly predefined?: readonly string[];
}

/**
 * The managed-scope rules with their defaults applied (ADR 0024 Decision 1): `noun` defaults to
 * `"Schema"` and `predefined` to `["public"]`, the PostgreSQL scope. Shared by `checkManagedScope`
 * and the CLI's post-load validation of `managedSchemas`, so the defaults live in one place.
 */
export const normalizeManagedSchemaRules = (
  rules?: ManagedSchemaRules,
): Required<ManagedSchemaRules> => ({
  noun: rules?.noun ?? "Schema",
  predefined: rules?.predefined ?? ["public"],
});

/** Dialect capabilities. The caller owns comparison and logical planning. */
export interface Dialect<
  Ast,
  PhysicalPlan,
  E extends Error = Error,
  R = never,
  SemanticError extends Error = E,
  SemanticServices = R,
> {
  /**
   * Inserts each carried statement's original text, in the order given, at the fill point of `up`,
   * the script of a `DatabaseMigration.carry` plan: it replaces the placeholder line and keeps the
   * fill's subject lines (ADR 0050 Decision 1). In the same pass, each `inPlace` statement of `up`,
   * first token through terminator, is replaced with the carried statement's original text; when
   * that writes into another generated temporary table than the replaced statement, only the target
   * name is rewritten, and the statement is written in its encoded form. Fails when `up` has no
   * fill point, and with `StatementEditError` on an index out of range or a statement replaced
   * twice. Absent when the dialect cannot carry statements.
   */
  readonly carryStatements?: (
    up: string,
    carried: readonly CarriedSource[],
    inPlace?: readonly InPlaceCarry[],
  ) => Effect.Effect<string, E | Error, R>;
  /** Combine independently parsed schema documents in source order. */
  readonly combineSchemas?: (parts: readonly Ast[]) => Ast;
  /**
   * Applies edits to the statements of one source, through the dialect's own parser and codecs,
   * and returns the source with every character outside the edited statements unchanged.
   * `skip` removes the statement and its terminator; `retarget` rewrites, in that statement only,
   * the names that denote the missing object, and writes the statement in its encoded form. The
   * result is not replayed. Absent when the dialect cannot edit statements yet.
   */
  readonly editStatements?: (
    source: string,
    edits: readonly StatementEdit[],
  ) => Effect.Effect<string, E | StatementEditError, R>;
  /** The model of an empty database, used as the migration baseline before the first migration. Defaults to `{ tables: [] }`. */
  readonly emptyDatabaseSchema?: DatabaseSchema;
  readonly encodeMigration: (plan: PhysicalPlan) => Effect.Effect<string, E, R>;
  /**
   * When `true`, the dialect is a proof of concept with partial coverage: the CLI loads it only
   * when the project accepts it by `name` (`experimentalDialect`, ADR 0040). Absent means stable.
   */
  readonly experimental?: boolean;
  /**
   * Pure and synchronous. Asked by `checkDataFlows` about each authored write that may not fit
   * (ADR 0049 encodings E1 and E2). Absent: the dialect writes no fit guards.
   */
  readonly fitGuard?: (request: FitGuardRequest) => FitGuardAnswer;
  readonly format: (ast: Ast) => Effect.Effect<string, E, R>;
  readonly lowerMigration: (
    migration: DatabaseMigration,
    before: DatabaseSchema,
    after: DatabaseSchema,
  ) => Effect.Effect<PhysicalPlan, E, R>;
  /**
   * The managed-scope rules of a dialect with `supportsManagedSchemas` (ADR 0024 Decision 1):
   * the catalog names that exist and are managed without a schema file creating them, and the
   * noun of the scope diagnostics. Absent: `{ predefined: ["public"], noun: "Schema" }`.
   */
  readonly managedSchemaRules?: ManagedSchemaRules;
  readonly name: string;
  /**
   * The normal form used to compare structures (`diffStructures`). It folds only distinctions
   * the engine does not store: the column or table form of a constraint, an omitted constraint
   * name versus the name the engine derives, and constraint order. Identity when absent.
   */
  readonly normalizeSchema?: (schema: DatabaseSchema) => Effect.Effect<DatabaseSchema, E, R>;
  readonly parse: (source: string) => Effect.Effect<Ast, E, R>;
  /**
   * Replays a probe after a setup, as `replayProbesAfter` uses it (ADR 0061 Decision 16).
   * `replayAfter(setup)(probe)` succeeds and fails exactly as `toDatabaseSchema(combineSchemas([setup,
   * probe]), "after", { onDataStatement: () => {} })` followed, on success, by
   * `toDataFlow(combineSchemas([setup, probe]))` (`[]` without `toDataFlow`): the same flows with
   * the same document and statement indexes, and on failure a `SchemaDiffError` with the same
   * diagnostics. The setup is replayed once per `replayAfter(setup)` call; each probe starts from
   * the state after it. Absent means the probes replay as whole documents.
   */
  readonly replayAfter?: (
    setup: Ast,
  ) => (probe: Ast) => Effect.Effect<readonly StatementFlow[], E, R>;
  /** Derive semantic facts from a structural schema, including decoded snapshots. */
  readonly resolveSemanticSchema?: (
    schema: DatabaseSchema,
  ) => Effect.Effect<SemanticSchemaResolution, SemanticError, SemanticServices>;
  /**
   * What one parsed document declares and needs, to load the documents of a schema directory in
   * dependency order (ADR 0062 Decisions 2.2 and 2.5). Pure and synchronous; per document, so a
   * caller can cache it per file. A need lists what replay resolves at statement time and never
   * over-approximates: an extra edge can refuse a directory that loads today. The dialect leaves
   * out a need that an earlier statement of the same document declares. An edge exists from every
   * other document that declares the need's key. A key that no other document declares adds no
   * edge, and replay reports it as today. Absent: path order is kept.
   */
  readonly schemaDependencies?: (document: Ast) => DocumentDependencies;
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
   *
   * `options.onExternalUse` is honored only when this is `true`: it is told what references
   * resolved against externals, seeded or declared in the document, with that declaration's shape.
   * It reports on the same conversion, whose result and diagnostics do not depend on it (ADR 0038
   * Decision 1).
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
    options?: {
      readonly externals?: DatabaseExternals;
      /**
       * A dialect that parses data statements calls it once per data statement, in order, with
       * what the statement reads, writes and overwrites. The result and the diagnostics do not
       * depend on it (ADR 0046 Decision 1.4).
       */
      readonly onDataStatement?: (use: DataStatementUse) => void;
      readonly onExternalUse?: (use: ExternalUse) => void;
    },
  ) => Effect.Effect<DatabaseSchema, E, R>;
  /**
   * Replays `ast` as `toDatabaseSchema` does, with the same externals and combined documents, and
   * returns the flows of every statement of every document, in order (ADR 0048 Decision 3): at
   * least one per statement, several consecutive ones when it has several effects (ADR 0054
   * Decision 2). A document that does not replay fails as it does there. Absent means every data
   * statement is `Opaque` with `opaque` rows.
   */
  readonly toDataFlow?: (
    ast: Ast,
    options?: { readonly externals?: DatabaseExternals },
  ) => Effect.Effect<readonly StatementFlow[], E, R>;
  /** Classifies type changes and validates fallback literals for migration decisions. */
  readonly typeChange?: TypeChangeSupport;
}
