import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import {
  commentObjects,
  enumObjects,
  extensionObjects,
  externalObjects,
  foreignDataLabel,
  functionLabel,
  NotModelledYet,
  operatorFamilyLabel,
  operatorLabel,
  publicationMemberLabel,
  publicationMemberObjects,
  SchemaDiffError,
  schemaValueEqual,
  securityLabelObjects,
  tableKey,
  textSearchLabel,
  validateDatabase,
  virtualTableObjects,
} from "@uncutsql/core";
import type {
  DatabaseExternals,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  DataStatementUse,
  DiffDiagnostic,
  ExternalUse,
  MissingObject,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { AlterTable } from "./codecs/alter-table.ts";
import type { CreateDatabase } from "./codecs/create-database.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import type { TableName } from "./codecs/create-table/clauses.ts";
import type { CreateTable } from "./codecs/create-table/types.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { DataStatement } from "./codecs/data-statements.ts";
import type { AlterDatabase, DropDatabase } from "./codecs/database-changes.ts";
import type { DeclareExternalTable } from "./codecs/declare-external.ts";
import type { Statement } from "./codecs/schema.ts";
import type { DropTable, DropView, RenameTable } from "./codecs/table-changes.ts";
import { statementLocation } from "./documents.ts";
import { familyGrammar } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import { alterTableModel, describeAction, renameReferencedColumns } from "./model/alterations.ts";
import type { CharsetPair } from "./model/charsets.ts";
import {
  dataStatementLabel,
  dataStatementMeta,
  dataStatementTable,
} from "./model/data-resolution.ts";
import type { DataResolutionContext } from "./model/data-resolution.ts";
import {
  caseVariantExternal,
  checkExternalReference,
  checkExternalShape,
  comparableExternalTables,
  externalDeclarationKey,
  externalKey,
  externalReferencePartKey,
  externalStatements,
  externalTableModel,
  forwardExternalDeclaration,
  nonAsciiAliasCandidate,
  nonAsciiAliasReason,
  orderExternalTables,
  seedTablesOf,
} from "./model/externals.ts";
import type { DeclarationEvent, VisibleExternals } from "./model/externals.ts";
import { namespaceModel, relationIdentity, relationLabel } from "./model/identity.ts";
import { checkFormDependence, checkIndexTypes, withIndex } from "./model/indexes.ts";
import type { LiveKey } from "./model/indexes.ts";
import {
  caseKey,
  compareNameParts,
  foldKey,
  isSystemDatabase,
  systemDatabases,
} from "./model/names.ts";
import { checkNamespaceShape, namespaceStatement } from "./model/namespaces.ts";
import { normalForm } from "./model/normal-form.ts";
import { modelRules, mysqlModelProfile } from "./model/profile.ts";
import type { ModelProfile, ModelRules } from "./model/profile.ts";
import { renameReferences, renameTableModel } from "./model/renames.ts";
import { tableModel, tableSyntax } from "./model/tables.ts";
import { queryRelations, viewModel, viewsInDependencyOrder, viewSyntax } from "./model/views.ts";
import { virtualTablesUnsupported } from "./model/virtual-tables.ts";

type Side = DiffDiagnostic["side"];

/** The codes of a collision with an existing object. */
const collisions: ReadonlySet<string> = new Set([
  "CaseCollision",
  "DuplicateColumn",
  "DuplicateConstraintName",
  "IgnoredIfNotExists",
  "RelationNameCollision",
]);

/** The codes of a reference to a relation that does not exist. */
const absences: ReadonlySet<string> = new Set([
  "UndeclaredColumn",
  "UndeclaredTable",
  "UndeclaredView",
  "UnknownTable",
]);

/** The comparison key of a relation under the case rules: its database and folded name. */
const relationCaseKey = (identity: TableIdentity): string =>
  JSON.stringify([identity.schema ?? null, caseKey(identity.name)]);

/**
 * The declared identity that may alias `identity` under the full-identity rule (review turn 21
 * blocker 1, shared by the walk's declaration scans and canonical's pre-omission scan, review
 * turn 22 item 2): BOTH parts are compared with `compareNameParts` — never an exact schema
 * spelling only — and the pair is a possible alias whenever neither part is proven distinct and
 * at least one part is unproven. An unqualified identity (the connection database) is proven
 * distinct from any qualified one. Exact duplicates are not flagged here (no part is unproven) —
 * they are the registries' own checks — and proven ASCII case variants are found by the key
 * registries and reported as case collisions, so this scan finds only the unproven pairs those
 * keys intentionally miss: a declaration never asserts an unproven case relationship and never
 * stays silent about a possible alias. Ill-typed identities are skipped, never compared.
 */
const unprovenDeclaration = (
  identity: TableIdentity,
  others: readonly TableIdentity[],
): TableIdentity | undefined =>
  others.find((item) => {
    if (typeof item?.name !== "string") {
      return false;
    }
    if (item.schema !== undefined && typeof item.schema !== "string") {
      return false;
    }
    const schemaRelation =
      identity.schema === undefined || item.schema === undefined
        ? identity.schema === item.schema
          ? "exact"
          : "distinct"
        : compareNameParts(item.schema, identity.schema);
    const nameRelation = compareNameParts(item.name, identity.name);
    return (
      schemaRelation !== "distinct" &&
      nameRelation !== "distinct" &&
      (schemaRelation === "unproven" || nameRelation === "unproven")
    );
  });

/** The MySQL wording of the scope diagnostic of an external table in a managed database. */
const externalScopeMessage = (identity: TableIdentity): string =>
  `External table ${relationLabel(identity)} is in managed database ${identity.schema}; declare it with CREATE TABLE, or move it out of the managed scope`;

/** The two directions of a model profile (ADR 0012 Decision 4). */
export interface MysqlModel {
  /** Writes a model back as statements, under the same profile. */
  readonly fromDatabaseSchema: (
    model: DatabaseSchema,
  ) => Effect.Effect<readonly Statement[], EncodeError | SchemaDiffError>;
  /** The normal form of ADR 0036 Decision 5, under the profile's names and key-part rule. */
  readonly normalizeSchema: (model: DatabaseSchema) => Effect.Effect<DatabaseSchema>;
  /**
   * Maps a schema document to the shared model (ADR 0009 Decisions 3, 5 and 6), under the
   * profile's charset table, constraint-name scope and key-part rule.
   */
  readonly toDatabaseSchema: (
    statements: readonly Statement[],
    side?: Side,
    options?: ReplayOptions,
  ) => Effect.Effect<DatabaseSchema, SchemaDiffError>;
}

/**
 * The per-call options of `toDatabaseSchema` (MYF-03 S4; ADR 0036 amendment A2, ADR 0038
 * Decision 1), the same shape as core's `Dialect.toDatabaseSchema` options. They are honoured
 * only by a profile with external tables (`supportsExternalTables`): a closed profile ignores
 * them, as it refuses authored declarations.
 */
export interface ReplayOptions {
  /**
   * External tables declared elsewhere, counting as declared before the first statement: a
   * qualified one is visible while its database is unmanaged, hidden while the document manages
   * that database and visible again once it is dropped; an unqualified one is never visible,
   * without a diagnostic. An authored declaration replaces the seed of its key from its
   * statement. Visible seeds come first in the result's `externals.tables`, then the authored
   * declarations, both in their own order.
   */
  readonly externals?: DatabaseExternals;
  /**
   * Called once per data statement, in order, with what it reads, writes and overwrites. Not yet
   * invoked: the MySQL grammar has no data statements (MYF-05).
   */
  readonly onDataStatement?: (use: DataStatementUse) => void;
  /**
   * Told, on success only, what references resolved against external tables, seeded or authored,
   * each use at its reference statement with the used columns and key. The result and the
   * diagnostics do not depend on it.
   */
  readonly onExternalUse?: (use: ExternalUse) => void;
}

/**
 * Internal (MYF-05 restricted slice): the data handler of one replay, called for a data statement
 * (Truncate, Delete or Insert) and for any tag outside the old union and the data tags, with the
 * walk context the resolution reads. It is not part of the public model: `MysqlModel.toDatabaseSchema`
 * and `ReplayOptions` are unchanged, and without a handler a hand-built data statement fails
 * closed in the walk.
 */
export type MysqlDataHandler = (
  statement: Statement | DataStatement,
  at: number,
  context: DataResolutionContext,
) => void;

/**
 * The model of a profile: each field given replaces MySQL's (`mysqlModelProfile`). The exported
 * `toDatabaseSchema` and `fromDatabaseSchema` are `mysqlModel()`'s. Instances share no state.
 */
export const mysqlModel = (profile: Partial<ModelProfile> = {}): MysqlModel => {
  const rules = modelRules({ ...mysqlModelProfile, ...profile });
  return {
    fromDatabaseSchema: (model) => fromSchema(rules, model),
    normalizeSchema: (model) => normalForm(rules, model),
    toDatabaseSchema: (statements, side, options) => toSchema(rules, statements, side, options),
  };
};

/**
 * Maps a MySQL schema document to the shared model (ADR 0009 Decisions 3, 5 and 6). A database
 * is a namespace and the `schema` of its objects; an unqualified object has no `schema`, and
 * `namespaces` holds one entry per `CREATE DATABASE`, possibly none. Charset pairs are resolved
 * once, column ← table ← declared database; the server's and the connection database's defaults
 * are not.
 *
 * Statements apply in source order, as MySQL executes them (ADR 0036 Decision 3): a qualifier
 * must name a database that an earlier `CREATE DATABASE` declares and no later `DROP DATABASE`
 * removed, and `IF NOT EXISTS` on an existing object adds nothing. `ALTER DATABASE` changes the
 * defaults that later tables inherit. The column actions of `ALTER TABLE` (`model/alterations.ts`),
 * `DROP TABLE`, `DROP VIEW` and `RENAME TABLE` apply whole or
 * not at all; a rename carries into foreign keys, and view bodies, checked at `CREATE VIEW`, are
 * kept as written. A `DECLARE EXTERNAL TABLE` registers an external table under `externals`, in
 * written order and with duplicates kept, in a registry no managed statement reads or mutates: an
 * unqualified declaration is refused because the connection database is always managed, and a
 * qualified one is refused when its database is managed — declared by an earlier `CREATE
 * DATABASE`, or still declared when the document ends. A case variant of a declared database is
 * reported as a case mismatch, as managed relations report it, and a declaration in an undeclared
 * database needs no `CREATE DATABASE`. Case variants of relation names collide across the managed
 * and external registries in either declaration order. Names that differ only by case, and
 * references whose spelling differs from the declaration only by case, are reported, since their
 * meaning depends on `lower_case_table_names`. It fails with a `SchemaDiffError` listing every
 * diagnostic, each with the `statement` (and, in a combined document, the `document`) it comes
 * from.
 *
 * `options.externals` seeds the replay with external tables declared elsewhere (MYF-03 S4; ADR
 * 0036 amendment A2): they count as declared before the first statement, one is hidden while its
 * database is managed and visible again once it is dropped, an unqualified one is never visible
 * without a diagnostic, and an authored declaration replaces the seed of its key from its
 * statement. Each seed is proven by the complete S3 declaration read-back validation before it is
 * deduplicated or read — datatype bounds, canonicalization and the identifier rules hold of a
 * seed exactly as of an authored declaration — and one the proof refuses is no seed, skipped
 * atomically without a diagnostic. Visible seeds come first in the result's `externals.tables`, then the authored
 * declarations. `options.onExternalUse` is told, on success only, what references resolved
 * against external tables, each use at its reference statement (ADR 0038 Decision 1); the result
 * and the diagnostics do not depend on it. Both are honoured only by a profile with external
 * tables.
 */
const toSchema = (
  rules: ModelRules,
  statements: readonly (Statement | DataStatement)[],
  side: Side = "after",
  options: ReplayOptions = {},
  data?: MysqlDataHandler,
): Effect.Effect<DatabaseSchema, SchemaDiffError> =>
  Effect.flatMap(proveSeedTables(rules, options), (seedTables) =>
    walkSchema(rules, statements, side, options, seedTables, data),
  );

/**
 * The per-call seed tables, each proven before it is deduplicated or read (MYF-03 S4 review):
 * the complete S3 declaration read-back validation — the shared gateway `externalDeclarations`,
 * with its shape gate, strict writer, core diagnostics and encode/reparse/walk/comparison
 * proof — run over the candidate alone, so datatype bounds, canonicalization and the identifier
 * rules hold of a seed exactly as they hold of an authored declaration; no partial duplicate
 * list of bounds is maintained in the seed shape check. A candidate the proof refuses is no
 * seed: skipped atomically, never winning first-key-wins, never reaching a result, a reference
 * or the use callback, and never diagnosing. An unqualified candidate is refused by the writer,
 * as an unqualified declaration is — it was never visible, so nothing observable changes. A
 * closed profile reads no seed at all. Plain JSON-restored data is the contract: arbitrary
 * accessors and proxies are not guarded.
 */
const proveSeedTables = (
  rules: ModelRules,
  options: ReplayOptions,
): Effect.Effect<readonly DatabaseTable[]> =>
  rules.supportsExternalTables && options.externals !== undefined
    ? seedTablesOf(options.externals, rules, (table) => proveSeedTable(rules, table))
    : Effect.succeed([]);

/** Whether the complete S3 read-back validation accepts the candidate as a declaration. */
const proveSeedTable = (rules: ModelRules, table: DatabaseTable): Effect.Effect<boolean> =>
  externalDeclarations(rules, { externals: { tables: [table] }, tables: [] }).pipe(
    Effect.map(() => true),
    // Total: any refusal or defect — the proof is a yes/no gate, never a diagnostic — is no seed.
    Effect.catchCause(() => Effect.succeed(false)),
  );

/** The walk of `toSchema`, with the proven seed tables already ingested. */
const walkSchema = (
  rules: ModelRules,
  statements: readonly (Statement | DataStatement)[],
  side: Side,
  options: ReplayOptions,
  seedTables: readonly DatabaseTable[],
  data?: MysqlDataHandler,
): Effect.Effect<DatabaseSchema, SchemaDiffError> =>
  Effect.suspend(() => {
    const diagnostics: DiffDiagnostic[] = [];
    // Databases that a refused DROP DATABASE keeps: what then collides with them is not reported.
    const kept = new Set<string>();
    // The relations that a refused ALTER, DROP or RENAME names: nothing more is reported on their
    // existence (ADR 0036 Decision 3).
    const failed = new Set<string>();
    const report = (
      table: TableIdentity,
      code: string,
      message: string,
      column?: string,
      missing?: MissingObject,
    ) => {
      if (table.schema !== undefined && kept.has(table.schema) && collisions.has(code)) {
        return;
      }
      if (failed.has(tableKey(table)) && (collisions.has(code) || absences.has(code))) {
        return;
      }
      diagnostics.push({
        code,
        message,
        side,
        table,
        ...(column === undefined ? {} : { column }),
        ...(missing === undefined ? {} : { missing }),
      });
    };
    const namespaces = new Map<
      string,
      { readonly model: DatabaseNamespace; readonly pair: CharsetPair | undefined }
    >();
    const namespaceCase = new Map<string, string>();
    let relations = new Map<string, DatabaseTable>();
    // Views share the table name space, and its case rules.
    const views = new Map<string, DatabaseView>();
    const relationCase = new Map<string, string>();
    /**
     * The external tables the document declares, in written order and with duplicates kept so
     * `validateDatabase` reports them, each with the statement that declared it and whether its
     * scope diagnostic was already reported there. A registry separate from the managed relations
     * and views: no ALTER, DROP, RENAME or CREATE INDEX reads or mutates it.
     */
    const externalDeclarations: {
      readonly position: number;
      readonly scopeReported: boolean;
      readonly table: DatabaseTable;
    }[] = [];
    /**
     * The case registry of the external tables, separate from `relationCase` but checked against
     * it at every declaration and rename destination, so a managed relation and an external table
     * that differ only by case collide in either declaration order. It is keyed by the fail-closed
     * declaration key — the database spelling exact, the name by the proven part key — so only
     * proven ASCII case variants share a key; a non-ASCII pair no fold can compare is refused by
     * the `unprovenDeclaration` scan instead (review turn 20, blocker 1). Every distinct spelling
     * is recorded whatever the collision outcome, and no managed statement ever removes an entry,
     * so managed removal cannot erase external case membership.
     */
    const externalCase = new Map<string, Set<string>>();
    // The exact tableKeys of the external declarations already made: an exact duplicate adds only
    // its DuplicateExternal, not another case collision.
    const externalKeys = new Set<string>();
    /**
     * The external tables a reference can resolve to (MYF-03 S2b): the qualified declarations the
     * walk has already reached, indexed by exact table key and by case-folded database and name,
     * the first declaration winning in both. A registry separate from the managed relations and
     * views: reading a visible external table is a read, never a mutation, and an unqualified
     * declaration is refused and never visible, so an unqualified reference stays in the
     * connection database.
     */
    const visibleExternals = {
      byCaseKey: new Map<string, DatabaseTable>(),
      byKey: new Map<string, DatabaseTable>(),
    };
    // The proven per-call seed tables (MYF-03 S4; ADR 0036 amendment A2) arrive ingested from
    // `proveSeedTables`: external tables declared elsewhere, counting as declared before the
    // first statement, each already proven by the complete S3 read-back validation. Only a
    // profile with external tables reads them; a closed profile ignores the option, as it
    // refuses authored declarations.
    /** The keys whose seed an authored declaration has replaced, from that statement on. */
    const seedShadowed = new Set<string>();
    /**
     * The seeds visible now: qualified, their database not managed by a live `CREATE DATABASE`
     * under the fail-closed name relation — an exact or proven-ASCII case-variant spelling hides
     * the seed in either direction while the database is managed, and the seed is visible again
     * once it is dropped — and not replaced by an authored declaration. A non-ASCII pair no fold
     * can compare does NOT hide the seed: hiding it would silently suppress the references that
     * the dedicated alias diagnostic must refuse (review turn 20, blocker 1). Seeds never cause
     * a diagnostic by existing.
     */
    const visibleSeeds = (): readonly DatabaseTable[] =>
      seedTables.filter((table) => {
        const schema = table.identity.schema;
        return (
          typeof schema === "string" &&
          ![...namespaces.keys()].some((name) => {
            const relation = compareNameParts(name, schema);
            return relation === "exact" || relation === "case-variant";
          }) &&
          !seedShadowed.has(tableKey(table.identity))
        );
      });
    /** The live managed namespace whose spelling no fold can compare with `schema`, if any. */
    const unprovenNamespace = (schema: string): string | undefined =>
      [...namespaces.keys()].find((name) => compareNameParts(name, schema) === "unproven");
    /**
     * The live managed namespace a VISIBLE seed's database may alias, if one exists (review turn
     * 21 blocker 2). An unproven seed-schema/managed-namespace pair deliberately leaves the seed
     * visible, so an otherwise exact reference to that seed is AMBIGUOUS — it may name the
     * managed database's object — and every reference path refuses it with the dedicated
     * diagnostic before any validation attribution or use recording. The seed is not hidden
     * (hiding would recreate a suppressible absence), and the ambiguity clears when the
     * namespace is dropped. Authored declarations are scope-checked at their own statement, so
     * only seeds carry this ambiguity.
     */
    const ambiguousSeedNamespace = (table: DatabaseTable): string | undefined => {
      const schema = table.identity.schema;
      return typeof schema === "string" && visibleSeeds().includes(table)
        ? unprovenNamespace(schema)
        : undefined;
    };
    /** The exact-keyed visible seeds ambiguous with a live managed namespace, for `checkReference`. */
    const ambiguousSeedMap = (): ReadonlyMap<string, string> => {
      const map = new Map<string, string>();
      for (const seed of visibleSeeds()) {
        const schema = seed.identity.schema;
        if (typeof schema === "string") {
          const namespace = unprovenNamespace(schema);
          if (namespace !== undefined) {
            map.set(tableKey(seed.identity), namespace);
          }
        }
      }
      return map;
    };
    /**
     * The externals a reference resolves against (MYF-03 S4): the reached authored declarations
     * and the currently visible seeds, the authored winning on a shared key or case key — an
     * authored declaration replaces the seed of its key from its statement, the seed being
     * visible until then.
     */
    const resolutionExternals = (): VisibleExternals => {
      const seeds = visibleSeeds();
      if (seeds.length === 0) {
        return visibleExternals;
      }
      return {
        byCaseKey: new Map([
          ...seeds.map((table) => [externalReferencePartKey(table.identity), table] as const),
          ...visibleExternals.byCaseKey,
        ]),
        byKey: new Map([
          ...seeds.map((table) => [tableKey(table.identity), table] as const),
          ...visibleExternals.byKey,
        ]),
      };
    };
    /**
     * The uses of external tables the walk reached, recorded at their reference statements and
     * reported on success only, in source order and deduplicated (MYF-03 S4; ADR 0038 Decision
     * 1). A failing replay never reports.
     */
    const uses: { readonly at: number; readonly use: ExternalUse }[] = [];
    /**
     * The part of an external table a reference uses: the used columns and, for a foreign key,
     * the exactly matching ordered key; a view use names the table only.
     */
    const usePart = (
      table: DatabaseTable,
      columns: readonly string[],
      foreignKey: boolean,
    ): DatabaseTable => {
      const used = new Set(columns);
      const key = foreignKey ? externalKey(table, columns) : undefined;
      return {
        columns: table.columns.filter((column) => used.has(column.key)),
        constraints: key === undefined ? [] : [key],
        identity: table.identity,
        name: table.name,
        options: table.options,
      };
    };
    const recordUse = (
      at: number,
      table: DatabaseTable,
      columns: readonly string[],
      foreignKey: boolean,
    ): void => {
      if (options.onExternalUse === undefined) {
        return;
      }
      uses.push({
        at,
        use: {
          ...statementLocation(statements, at),
          externals: { tables: [usePart(table, columns, foreignKey)] },
        },
      });
    };
    /** Reports the recorded uses on success, in source order, identical uses told once. */
    const reportUses = (): void => {
      const tell = options.onExternalUse;
      if (tell === undefined) {
        return;
      }
      const reported = new Set<string>();
      for (const { use } of uses.toSorted((left, right) => left.at - right.at)) {
        const key = JSON.stringify(use);
        if (!reported.has(key)) {
          reported.add(key);
          tell(use);
        }
      }
    };
    /**
     * The document's dated declaration events (MYF-03 S2b): every qualified authored external
     * declaration and every managed relation declaration — CREATE TABLE, CREATE VIEW and RENAME
     * TABLE destinations, as `schemaDependencies` declares them — with its statement position.
     * Forward-reference decisions use only the events later than the reference, so an earlier
     * declaration that a DROP or RENAME removed cannot suppress a forward external, and a later
     * managed declaration keeps the base forward leniency.
     */
    const declarationEvents: readonly DeclarationEvent[] = statements.flatMap(
      (statement, position): readonly DeclarationEvent[] => {
        switch (statement._tag) {
          case "DeclareExternalTable":
            return rules.supportsExternalTables && statement.database !== undefined
              ? [
                  {
                    external: true,
                    identity: relationIdentity(statement.database, statement.name),
                    position,
                  },
                ]
              : [];
          case "CreateTable":
          case "CreateView":
            return [
              {
                external: false,
                identity: relationIdentity(statement.database, statement.name),
                position,
              },
            ];
          case "RenameTable":
            return statement.renames.map((item) => ({
              external: false,
              identity: relationIdentity(item.to.database, item.to.name),
              position,
            }));
          default:
            return [];
        }
      },
    );
    // The live managed relations and views, keyed by the fail-closed reference part key,
    // recomputed at each statement: references within a statement see the state before it, and a
    // live managed relation or view matching a target on an exact or proven-ASCII key takes
    // precedence over any external lookup. A non-ASCII alias does not take precedence — the
    // dedicated alias check below refuses it instead of the suppressible base path (review turn
    // 20, blocker 4). Purely managed diagnostics keep the managed `relationCase` registry.
    let managedCaseKeys: ReadonlySet<string> = new Set();
    // The database spellings already reported as case-mismatched by an external declaration:
    // as with managed relations, the mismatch is reported once per written name.
    const externalCaseMismatch = new Set<string>();

    /** A recorded external spelling of the case-key that differs from `name`, if one exists. */
    const externalCaseCollision = (key: string, name: string): string | undefined => {
      for (const spelling of externalCase.get(key) ?? []) {
        if (spelling !== name) {
          return spelling;
        }
      }
      return undefined;
    };
    const constraintNames = new Set<string>();
    // The foreign keys' generated keys the server holds, per table (ADR 0010 fact 5).
    const generated = new Map<string, readonly LiveKey[]>();

    // The databases already reported as missing: nothing more is reported on them.
    const missing = new Set<string>();
    // The statement that declares each table and view, for the checks made on the whole document.
    const origin = new Map<string, number>();
    let position = 0;

    /** Checks a database name against the declared ones; `false` when it names none. */
    const database = (
      owner: TableIdentity,
      name: string,
      mismatch: (declared: string) => string,
      undeclared: string,
    ): boolean => {
      if (namespaces.has(name)) {
        return true;
      }
      if (!missing.has(name)) {
        missing.add(name);
        const declared = namespaceCase.get(caseKey(name));
        if (declared !== undefined) {
          report(owner, "CaseMismatch", mismatch(declared));
        } else {
          report(owner, "UndeclaredNamespace", undeclared);
        }
      }
      return false;
    };

    /** Checks the qualifier of an object. */
    const qualifier = (owner: TableIdentity, name: string, what: string): boolean =>
      database(
        owner,
        name,
        (declared) =>
          `${what} refers to database ${name}, declared as ${declared}: the spellings differ only by case`,
        `${what} is in database ${name}, which no earlier CREATE DATABASE declares`,
      );

    /** Checks the target of `ALTER DATABASE` or `DROP DATABASE`. */
    const target = (name: string, verb: string): boolean =>
      database(
        { name },
        name,
        (declared) =>
          `${verb} ${name}: database ${name} is declared as ${declared}: the spellings differ only by case`,
        `${verb} ${name}: database ${name} is not declared by an earlier statement`,
      );

    const createDatabase = (statement: CreateDatabase) => {
      const identity = { name: statement.name };
      if (isSystemDatabase(statement.name)) {
        report(
          identity,
          "SystemDatabase",
          `Database ${statement.name} is a system database (${systemDatabases.join(", ")}) and cannot be declared`,
        );
      }
      const resolved = rules.charsets.optionsCharsetPair(statement.options);
      if (Result.isFailure(resolved)) {
        report(
          identity,
          "InvalidCharset",
          `Database ${statement.name}: ${resolved.failure.message}`,
        );
      }
      const pair = Result.isSuccess(resolved) ? resolved.success : undefined;
      const model = namespaceModel(statement.name, pair);
      const existing = namespaces.get(statement.name);
      if (existing !== undefined && kept.has(statement.name)) {
        return;
      }
      if (existing !== undefined) {
        if (
          !statement.ifNotExists ||
          !schemaValueEqual(
            existing.model as unknown as SchemaValue,
            model as unknown as SchemaValue,
          )
        ) {
          report(
            identity,
            statement.ifNotExists ? "IgnoredIfNotExists" : "DuplicateNamespace",
            statement.ifNotExists
              ? `CREATE DATABASE IF NOT EXISTS ${statement.name} differs from the existing database and would be skipped`
              : `Database ${statement.name} is created twice`,
          );
        }
        return;
      }
      const other = namespaceCase.get(caseKey(statement.name));
      if (other !== undefined) {
        report(
          identity,
          "CaseCollision",
          `Databases ${other} and ${statement.name} differ only by case: their meaning depends on lower_case_table_names`,
        );
      } else {
        namespaceCase.set(caseKey(statement.name), statement.name);
      }
      namespaces.set(statement.name, { model, pair });
      missing.delete(statement.name);
    };

    // Existing tables keep their pair: only later tables inherit the new one.
    const alterDatabase = (statement: AlterDatabase) => {
      const { name } = statement;
      if (!target(name, "ALTER DATABASE")) {
        return;
      }
      const resolved = rules.charsets.optionsCharsetPair(statement.options);
      if (Result.isFailure(resolved)) {
        report({ name }, "InvalidCharset", `ALTER DATABASE ${name}: ${resolved.failure.message}`);
        return;
      }
      namespaces.set(name, {
        model: namespaceModel(name, resolved.success),
        pair: resolved.success,
      });
    };

    /** Removes a table or view and the names it claims. */
    const removeRelation = (identity: TableIdentity) => {
      const key = tableKey(identity);
      const table = relations.get(key);
      if (table !== undefined) {
        const nameScope = rules.constraintNameScope;
        for (const name of nameScope.names(table)) {
          constraintNames.delete(JSON.stringify([nameScope.scope(identity), foldKey(name)]));
        }
      }
      relations.delete(key);
      views.delete(key);
      generated.delete(key);
      origin.delete(key);
      if (relationCase.get(relationCaseKey(identity)) === identity.name) {
        relationCase.delete(relationCaseKey(identity));
      }
    };

    // The objects of the database go with it; MySQL refuses to drop a table that a foreign key of
    // another database references.
    const dropDatabase = (statement: DropDatabase) => {
      const { name } = statement;
      if (!target(name, "DROP DATABASE")) {
        return;
      }
      for (const table of relations.values()) {
        const reference =
          table.identity.schema === name
            ? undefined
            : table.constraints.find(
                (item) => item.kind === "ForeignKey" && item.properties["database"] === name,
              );
        if (reference !== undefined) {
          report(
            { name },
            "DependentObject",
            `DROP DATABASE ${name}: a foreign key of table ${relationLabel(table.identity)} references table ${name}.${String(reference.properties["table"])}`,
          );
          kept.add(name);
          return;
        }
      }
      for (const { identity } of [...relations.values(), ...views.values()]) {
        if (identity.schema === name) {
          removeRelation(identity);
        }
      }
      namespaces.delete(name);
      missing.delete(name);
      if (namespaceCase.get(caseKey(name)) === name) {
        namespaceCase.delete(caseKey(name));
      }
    };

    const createTable = (statement: CreateTable) => {
      const identity = relationIdentity(statement.database, statement.name);
      const label = relationLabel(identity);
      const local = (code: string, message: string, column?: string) =>
        report(identity, code, message, column);
      if (statement.database !== undefined) {
        qualifier(identity, statement.database, `Table ${label}`);
      }
      const inherited =
        statement.database === undefined ? undefined : namespaces.get(statement.database)?.pair;
      const { live, table } = tableModel(statement, identity, inherited, local, rules);
      // Foreign-key targets: declared databases, the declared spelling of known tables, and the
      // external tables the walk has already reached.
      for (const item of table.constraints) {
        if (item.kind !== "ForeignKey") {
          continue;
        }
        const target = relationIdentity(
          item.properties["database"] as string | undefined,
          item.properties["table"] as string,
        );
        const key = tableKey(target);
        // External resolution comes after the managed relations and views — a live one
        // case-matching the target included, which keeps the base path below — and before the
        // qualifier check: an external table's database needs no CREATE DATABASE. A reached
        // declaration resolves by exact key; a reached or later declaration whose database or name
        // spelling differs only by case is a CaseMismatch, neither a resolution nor a missing
        // object; a qualified target only a later external declaration names exactly is a forward
        // reference and fails here, unless a later managed declaration case-matches, where the
        // base forward leniency stays. A self-reference follows the same path: the table being
        // created is not yet live and its own declaration event is not later than the reference,
        // so only an external declaration case-matching it resolves or fails here, and a genuine
        // managed self-reference falls through to the base path's own self-check.
        if (
          target.schema !== undefined &&
          !relations.has(key) &&
          !views.has(key) &&
          !managedCaseKeys.has(externalReferencePartKey(target))
        ) {
          const resolution = resolutionExternals();
          const external = resolution.byKey.get(key);
          if (external !== undefined) {
            // Review turn 21 blocker 2: an exact match against a seed whose database may alias a
            // live managed namespace is ambiguous — refused before any validation attribution or
            // use recording, as in every reference path. The seed stays visible and the
            // ambiguity clears when the namespace is dropped.
            const ambiguous = ambiguousSeedNamespace(external);
            if (ambiguous !== undefined) {
              local(
                "UnprovenCaseAlias",
                `A foreign key of ${label} refers to table ${relationLabel(target)}, whose database ${target.schema} may alias the managed database ${ambiguous}: no Unicode fold is proven for their non-ASCII spellings, so the possible case alias is refused; write the exact stored spelling`,
              );
              continue;
            }
            checkExternalReference(item, external, (code, message, column, missing) =>
              report(identity, code, `A foreign key of ${label}: ${message}`, column, missing),
            );
            // The use is recorded at the reference statement, whether or not the reference
            // itself is clean: a failing replay never reports (MYF-03 S4).
            recordUse(
              position,
              external,
              item.properties["referencedColumns"] as readonly string[],
              true,
            );
            continue;
          }
          const caseMismatch = (declared: TableIdentity) =>
            local(
              "CaseMismatch",
              declared.schema !== target.schema
                ? `A foreign key of ${label} refers to database ${target.schema}, declared as ${declared.schema}: the spellings differ only by case`
                : `A foreign key of ${label} refers to table ${relationLabel(target)}, declared as ${declared.name}: the spellings differ only by case`,
            );
          const variant = caseVariantExternal(resolution, target);
          if (variant !== undefined) {
            caseMismatch(variant.identity);
            continue;
          }
          const forward = forwardExternalDeclaration(declarationEvents, position, target);
          if (forward !== undefined) {
            if (forward.exact) {
              local(
                "UndeclaredTable",
                `A foreign key of ${label} refers to table ${relationLabel(target)}, which no earlier CREATE TABLE or DECLARE EXTERNAL TABLE declares`,
              );
            } else {
              caseMismatch(forward.event.identity);
            }
            continue;
          }
          // Fail-closed non-ASCII (decision 2026-12-25 item 11): a qualified reference that
          // resolves to no declaration exactly and may alias a non-ASCII spelling is refused
          // with a dedicated diagnostic — never an ordinary absence, which the script-diagnostics
          // adapter could suppress as a missing external — instead of falling through to the
          // managed path. The managed-precedence guard above uses the same fail-closed part key,
          // so a managed relation keeps precedence only on an exact or proven-ASCII match, and
          // purely managed documents involve no externals, so managed behavior is untouched. The
          // candidacy is deliberately broad (see `nonAsciiAliasCandidate`): an all-ASCII reference
          // in a database that declares a non-ASCII external name is refused too — the price of
          // inventing no Unicode mapping — and the message names the side that carries the
          // non-ASCII spelling.
          const alias = nonAsciiAliasCandidate(resolution, declarationEvents, target);
          if (alias !== undefined) {
            local(
              "UnprovenCaseAlias",
              `A foreign key of ${label} refers to table ${relationLabel(target)} ${nonAsciiAliasReason(alias, target)}`,
            );
            continue;
          }
        }
        // The table's own database is checked above.
        if (
          target.schema !== undefined &&
          target.schema !== identity.schema &&
          !qualifier(identity, target.schema, `A foreign key of ${label}`)
        ) {
          continue;
        }
        if (relations.has(key) || key === tableKey(identity)) {
          continue;
        }
        const declared =
          relationCaseKey(target) === relationCaseKey(identity)
            ? identity.name
            : relationCase.get(relationCaseKey(target));
        if (declared !== undefined) {
          local(
            "CaseMismatch",
            `A foreign key of ${label} refers to table ${relationLabel(target)}, declared as ${declared}: the spellings differ only by case`,
          );
        }
      }
      // Constraint names are unique within the profile's scope (MySQL: CHECK and FOREIGN KEY
      // names per database).
      const nameScope = rules.constraintNameScope;
      const scope = nameScope.scope(identity);
      const names = nameScope.names(table).map((name) => ({
        key: JSON.stringify([scope, foldKey(name)]),
        name,
      }));
      const ownNames = new Set<string>();
      for (const { key, name } of names) {
        if (constraintNames.has(key) || ownNames.has(key)) {
          local(
            "DuplicateConstraintName",
            `Constraint name ${name} of ${label} is already used in ${nameScope.within} by a CHECK or FOREIGN KEY`,
          );
        }
        ownNames.add(key);
      }
      const key = tableKey(identity);
      const existing = relations.get(key);
      if (views.has(key)) {
        local("RelationNameCollision", `Table ${label} has the name of a view of its database`);
      } else if (existing === undefined) {
        // The external case registry is read here too: a table and an external table that differ
        // only by case collide in either declaration order. An equal spelling is an exact name
        // collision, not a case one, and is left to the registries' own checks. The managed
        // registry keeps its own fold for purely managed diagnostics; the external registry is
        // read by the fail-closed declaration key, so only proven ASCII case variants collide
        // through it (review turn 20, blocker 1).
        const caseKeyOf = relationCaseKey(identity);
        const declarationKey = externalDeclarationKey(identity);
        const managed = relationCase.get(caseKeyOf);
        const other =
          managed !== undefined && managed !== statement.name
            ? managed
            : externalCaseCollision(declarationKey, statement.name);
        if (other !== undefined) {
          local(
            "CaseCollision",
            `Tables ${other} and ${statement.name} of one database differ only by case: their meaning depends on lower_case_table_names`,
          );
        } else if (managed === undefined && !externalCase.has(declarationKey)) {
          relationCase.set(caseKeyOf, statement.name);
        }
        if (other === undefined) {
          // An external declaration whose spelling no Unicode fold can compare with this table is
          // refused with the dedicated diagnostic, never asserted as a case collision and never
          // left silent (review turn 20, blocker 1).
          const alias = unprovenDeclaration(
            identity,
            externalDeclarations.map((item) => item.table.identity),
          );
          if (alias !== undefined) {
            local(
              "UnprovenCaseAlias",
              `Tables ${relationLabel(alias)} and ${label} of one database may differ only by case: no Unicode fold is proven for non-ASCII spellings, so the possible alias is refused; write the exact stored spelling`,
            );
          }
        }
        relations.set(key, table);
        failed.delete(key);
        origin.set(key, position);
        generated.set(key, live);
        for (const item of ownNames) {
          constraintNames.add(item);
        }
      } else if (
        !statement.ifNotExists ||
        !schemaValueEqual(existing as unknown as SchemaValue, table as unknown as SchemaValue)
      ) {
        // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
        local(
          statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
          statement.ifNotExists
            ? `CREATE TABLE IF NOT EXISTS ${label} differs from the existing table and would be skipped`
            : `Table ${label} is declared twice in its database`,
        );
      }
    };

    // An external table lives outside the managed scope: its declaration registers it as written,
    // and no CREATE DATABASE is needed for its database. The connection database is always managed
    // and the document does not name it, so an unqualified declaration is refused; a qualified one
    // is refused when its database is managed — declared by an earlier CREATE DATABASE, or still
    // declared when the document ends, which the whole-document check below catches at this
    // declaration. A case variant of a declared database is a spelling error, reported as managed
    // relations report it.
    const declareExternalTable = (statement: DeclareExternalTable) => {
      const identity = relationIdentity(statement.database, statement.name);
      const label = relationLabel(identity);
      if (!rules.supportsExternalTables) {
        report(
          identity,
          "UnsupportedExternal",
          `DECLARE EXTERNAL TABLE ${label} is not supported yet by the ${rules.subsetName} model`,
        );
        return;
      }
      let scopeReported = false;
      if (statement.database === undefined) {
        report(
          identity,
          "ExternalInManagedNamespace",
          `External table ${label} is in the connection database, which is always managed; declare it with CREATE TABLE, or qualify it with a database the document does not declare`,
        );
        scopeReported = true;
      } else if (namespaces.has(statement.database)) {
        report(identity, "ExternalInManagedNamespace", externalScopeMessage(identity));
        scopeReported = true;
      } else {
        // The scope diagnostic applies to the exact spelling only; a proven ASCII case variant is
        // reported once per written name, as the managed qualifier reports it. A non-ASCII pair
        // no Unicode fold can compare is refused with the dedicated diagnostic instead of
        // asserting an unproven case relationship (review turn 20, blocker 1). The managed
        // qualifier keeps its own fold for purely managed references.
        const written = statement.database;
        const declared = [...namespaces.keys()].find(
          (name) => compareNameParts(name, written) !== "distinct",
        );
        if (declared !== undefined && !externalCaseMismatch.has(written)) {
          externalCaseMismatch.add(written);
          if (compareNameParts(declared, written) === "unproven") {
            report(
              identity,
              "UnprovenCaseAlias",
              `External table ${label} refers to database ${written}, declared as ${declared}: no Unicode fold is proven for their non-ASCII spellings, so the possible case alias is refused; write the exact stored spelling`,
            );
          } else {
            report(
              identity,
              "CaseMismatch",
              `External table ${label} refers to database ${written}, declared as ${declared}: the spellings differ only by case`,
            );
          }
        }
      }
      const table = externalTableModel(
        statement,
        (code, message, column) => report(identity, code, message, column),
        rules,
      );
      // Both case registries are read here and at the managed declarations and rename
      // destinations, so a relation and an external table that differ only by case collide in
      // either declaration order. The spelling is recorded whatever the outcome; an exact
      // duplicate of an earlier external declaration adds only its DuplicateExternal, which
      // `validateDatabase` reports, not another case collision. The external registry keys by the
      // fail-closed declaration key, so only proven ASCII case variants collide through it; a
      // pair no Unicode fold can compare is refused by the scan below (review turn 20, blocker 1).
      const id = tableKey(identity);
      const exactDuplicate = externalKeys.has(id);
      externalKeys.add(id);
      const declarationKey = externalDeclarationKey(identity);
      let spellings = externalCase.get(declarationKey);
      if (spellings === undefined) {
        spellings = new Set();
        externalCase.set(declarationKey, spellings);
      }
      spellings.add(statement.name);
      if (!exactDuplicate) {
        const managed = relationCase.get(relationCaseKey(identity));
        const proven =
          externalCaseCollision(declarationKey, statement.name) ??
          (managed !== undefined &&
          managed !== statement.name &&
          compareNameParts(managed, statement.name) === "case-variant"
            ? managed
            : undefined);
        if (proven !== undefined) {
          report(
            identity,
            "CaseCollision",
            `Relations ${proven} and ${statement.name} of one database differ only by case: their meaning depends on lower_case_table_names`,
          );
        } else {
          // No proven case pair: a declared spelling no Unicode fold can compare with this one —
          // external or managed — is refused with the dedicated diagnostic, never asserted as a
          // case collision and never left silent.
          const alias = unprovenDeclaration(identity, [
            ...externalDeclarations.map((item) => item.table.identity),
            ...[...relations.values(), ...views.values()].map((item) => item.identity),
          ]);
          if (alias !== undefined) {
            report(
              identity,
              "UnprovenCaseAlias",
              `Relations ${relationLabel(alias)} and ${label} of one database may differ only by case: no Unicode fold is proven for non-ASCII spellings, so the possible alias is refused; write the exact stored spelling`,
            );
          }
        }
      }
      externalDeclarations.push({ position, scopeReported, table });
      // Reference resolution reads the declarations the walk has reached, in source order. An
      // unqualified declaration is refused (the connection database is always managed) and never
      // becomes visible, so unqualified references stay in the connection database; a qualified
      // one is visible by its exact key whatever its scope diagnostic, which fails the document
      // on its own. The first declaration of a key wins, as a managed relation keeps its first
      // CREATE TABLE.
      if (identity.schema !== undefined) {
        const key = tableKey(identity);
        // An authored declaration replaces the seed of its key from this statement (MYF-03 S4).
        seedShadowed.add(key);
        if (!visibleExternals.byKey.has(key)) {
          visibleExternals.byKey.set(key, table);
          const folded = externalReferencePartKey(identity);
          if (!visibleExternals.byCaseKey.has(folded)) {
            visibleExternals.byCaseKey.set(folded, table);
          }
        }
      }
    };

    // The index lives in its table's database and joins the table's model.
    const createIndex = (statement: CreateIndex) => {
      const identity = relationIdentity(statement.database, statement.table);
      const label = relationLabel(identity);
      const local = (code: string, message: string) => report(identity, code, message);
      const what = `Index ${statement.name} on ${label}`;
      if (statement.database !== undefined && !qualifier(identity, statement.database, what)) {
        return;
      }
      const key = tableKey(identity);
      const table = relations.get(key);
      if (table !== undefined) {
        const next = withIndex(
          table,
          generated.get(key) ?? [],
          statement,
          local,
          rules.usableKeyPart,
        );
        relations.set(key, next.table);
        generated.set(key, next.live);
        return;
      }
      if (failed.has(key)) {
        return;
      }
      if (views.has(key)) {
        local("UnknownTable", `${what}: ${label} is a view, which has no index`);
        return;
      }
      const declared = relationCase.get(relationCaseKey(identity));
      local(
        declared === undefined ? "UnknownTable" : "CaseMismatch",
        declared === undefined
          ? `${what}: no earlier CREATE TABLE declares the table`
          : `${what} refers to table ${label}, declared as ${declared}: the spellings differ only by case`,
      );
    };

    // A view reads tables and views that earlier statements declare, in declared databases.
    const createView = (statement: CreateView) => {
      const identity = relationIdentity(statement.database, statement.name);
      const label = relationLabel(identity);
      const local = (code: string, message: string) => report(identity, code, message);
      if (statement.database !== undefined) {
        qualifier(identity, statement.database, `View ${label}`);
      }
      for (const target of queryRelations(statement.query)) {
        const key = tableKey(target);
        // A visible external table is read in its own database, which needs no CREATE DATABASE,
        // after the managed relations and views — a live one case-matching the target included,
        // which keeps the base path below. A reached or later declaration whose database or name
        // spelling differs only by case is a CaseMismatch, neither a read nor a missing object. An
        // unqualified name stays in the connection database and never reads an external table.
        // View column lists remain unchecked.
        if (
          target.schema !== undefined &&
          !relations.has(key) &&
          !views.has(key) &&
          !managedCaseKeys.has(externalReferencePartKey(target))
        ) {
          const resolution = resolutionExternals();
          const read = resolution.byKey.get(key);
          if (read !== undefined) {
            // Review turn 21 blocker 2: as in the foreign-key path, an exact match against a
            // seed whose database may alias a live managed namespace is ambiguous and refused
            // before the use is recorded.
            const ambiguous = ambiguousSeedNamespace(read);
            if (ambiguous !== undefined) {
              local(
                "UnprovenCaseAlias",
                `View ${label} reads ${relationLabel(target)}, whose database ${target.schema} may alias the managed database ${ambiguous}: no Unicode fold is proven for their non-ASCII spellings, so the possible case alias is refused; write the exact stored spelling`,
              );
              continue;
            }
            // A view use names the table only (MYF-03 S4).
            recordUse(position, read, [], false);
            continue;
          }
          const caseMismatch = (declared: TableIdentity) =>
            local(
              "CaseMismatch",
              declared.schema !== target.schema
                ? `A FROM table of view ${label} refers to database ${target.schema}, declared as ${declared.schema}: the spellings differ only by case`
                : `View ${label} reads ${relationLabel(target)}, declared as ${declared.name}: the spellings differ only by case`,
            );
          const variant = caseVariantExternal(resolution, target);
          if (variant !== undefined) {
            caseMismatch(variant.identity);
            continue;
          }
          const forward = forwardExternalDeclaration(declarationEvents, position, target);
          if (forward !== undefined && !forward.exact) {
            caseMismatch(forward.event.identity);
            continue;
          }
          // Fail-closed non-ASCII (decision 2026-12-25 item 11): as in the foreign-key path, an
          // unresolved reference that may alias a non-ASCII spelling is refused with the dedicated
          // diagnostic, never an ordinary absence the script-diagnostics adapter could suppress.
          // It runs only when no later declaration case-matches at all: an exact forward
          // declaration keeps the established base path below (source order), which reports it as
          // undeclared. Managed case-matches never reach this block (the guard above), and purely
          // managed documents involve no externals.
          if (forward === undefined) {
            const alias = nonAsciiAliasCandidate(resolution, declarationEvents, target);
            if (alias !== undefined) {
              local(
                "UnprovenCaseAlias",
                `View ${label} reads ${relationLabel(target)} ${nonAsciiAliasReason(alias, target)}`,
              );
              continue;
            }
          }
        }
        if (
          target.schema !== undefined &&
          !qualifier(identity, target.schema, `A FROM table of view ${label}`)
        ) {
          continue;
        }
        if (relations.has(key) || views.has(key) || failed.has(key)) {
          continue;
        }
        const declared = relationCase.get(relationCaseKey(target));
        local(
          declared === undefined ? "UnknownTable" : "CaseMismatch",
          declared === undefined
            ? `View ${label} reads ${relationLabel(target)}, which no earlier CREATE TABLE or CREATE VIEW declares`
            : `View ${label} reads ${relationLabel(target)}, declared as ${declared}: the spellings differ only by case`,
        );
      }
      const key = tableKey(identity);
      if (relations.has(key) || views.has(key)) {
        local(
          "RelationNameCollision",
          `View ${label} has the name of a table or view of its database`,
        );
        return;
      }
      // As in `createTable`, the external case registry is read too, in either declaration
      // order: the managed registry keeps its own fold key, the external registry is read by the
      // fail-closed declaration key, and the shared full-identity scan refuses a pair no Unicode
      // fold can compare before the view is registered (review turn 22, item 1).
      const caseKeyOf = relationCaseKey(identity);
      const declarationKey = externalDeclarationKey(identity);
      const managed = relationCase.get(caseKeyOf);
      const other =
        managed !== undefined && managed !== statement.name
          ? managed
          : externalCaseCollision(declarationKey, statement.name);
      if (other !== undefined) {
        local(
          "CaseCollision",
          `Relations ${other} and ${statement.name} of one database differ only by case: their meaning depends on lower_case_table_names`,
        );
      } else if (managed === undefined && !externalCase.has(declarationKey)) {
        relationCase.set(caseKeyOf, statement.name);
      }
      if (other === undefined) {
        const alias = unprovenDeclaration(
          identity,
          externalDeclarations.map((item) => item.table.identity),
        );
        if (alias !== undefined) {
          local(
            "UnprovenCaseAlias",
            `Relations ${relationLabel(alias)} and ${label} of one database may differ only by case: no Unicode fold is proven for non-ASCII spellings, so the possible alias is refused; write the exact stored spelling`,
          );
        }
      }
      views.set(key, viewModel(statement, identity));
      failed.delete(key);
      origin.set(key, position);
    };

    /** Checks that a statement's target is a relation of `kind`, reporting why it is not. */
    const existing = (
      identity: TableIdentity,
      kind: "table" | "view",
      verb: string,
      action = "",
    ): boolean => {
      const label = relationLabel(identity);
      const what = `${verb} ${label}${action}`;
      const local = (code: string, message: string) => report(identity, code, message);
      if (
        identity.schema !== undefined &&
        !database(
          identity,
          identity.schema,
          (declared) =>
            `${what}: database ${identity.schema} is declared as ${declared}: the spellings differ only by case`,
          `${what}: database ${identity.schema} is not declared by an earlier statement`,
        )
      ) {
        return false;
      }
      const key = tableKey(identity);
      if ((kind === "table" ? relations : views).has(key)) {
        return true;
      }
      if ((kind === "table" ? views : relations).has(key)) {
        local("WrongObjectKind", `${what}: ${label} is a ${kind === "table" ? "view" : "table"}`);
        return false;
      }
      const declared = relationCase.get(relationCaseKey(identity));
      if (declared !== undefined) {
        local(
          "CaseMismatch",
          `${what}: ${kind} ${label} is declared as ${declared}: the spellings differ only by case`,
        );
        return false;
      }
      local(
        kind === "table" ? "UndeclaredTable" : "UndeclaredView",
        `${what}: ${kind} ${label} is not declared by an earlier statement`,
      );
      return false;
    };

    const identityOf = (item: TableName) => relationIdentity(item.database, item.name);

    // All or none. A table referenced by tables of the same list is dropped: in any order, or
    // only after them (`dropListOrder`).
    const dropTable = (statement: DropTable) => {
      const targets = statement.tables.map(identityOf);
      const listed = new Set(targets.map(tableKey));
      const dropped = new Set<string>();
      let refused = false;
      for (const identity of targets) {
        const key = tableKey(identity);
        const label = relationLabel(identity);
        if (dropped.has(key)) {
          report(
            identity,
            "UndeclaredTable",
            `DROP TABLE ${label}: table ${label} is listed twice`,
          );
          refused = true;
          continue;
        }
        if (!existing(identity, "table", "DROP TABLE")) {
          refused = true;
          continue;
        }
        dropped.add(key);
        const child = [...relations].find(
          ([other, table]) =>
            !(rules.dropListOrder === "any" ? listed : dropped).has(other) &&
            table.constraints.some(
              (item) =>
                item.kind === "ForeignKey" &&
                tableKey(
                  relationIdentity(
                    item.properties["database"] as string | undefined,
                    item.properties["table"] as string,
                  ),
                ) === key,
            ),
        );
        if (child !== undefined) {
          report(
            identity,
            "DependentObject",
            `DROP TABLE ${label}: a foreign key of table ${relationLabel(child[1].identity)} references it`,
          );
          refused = true;
        }
      }
      if (refused) {
        for (const key of listed) {
          failed.add(key);
        }
        return;
      }
      for (const identity of targets) {
        removeRelation(identity);
      }
    };

    const dropView = (statement: DropView) => {
      const targets = statement.views.map(identityOf);
      const dropped = new Set<string>();
      let refused = false;
      for (const identity of targets) {
        const key = tableKey(identity);
        const label = relationLabel(identity);
        if (dropped.has(key)) {
          report(identity, "UndeclaredView", `DROP VIEW ${label}: view ${label} is listed twice`);
          refused = true;
        } else if (existing(identity, "view", "DROP VIEW")) {
          dropped.add(key);
        } else {
          refused = true;
        }
      }
      if (refused) {
        for (const identity of targets) {
          failed.add(tableKey(identity));
        }
        return;
      }
      for (const identity of targets) {
        removeRelation(identity);
      }
    };

    // The actions apply together or not at all; renamed columns carry into every foreign key.
    const alterTable = (statement: AlterTable) => {
      const identity = identityOf(statement.table);
      const key = tableKey(identity);
      const action = statement.actions[0];
      const detail = action === undefined ? "" : ` ${describeAction(action)}`;
      if (!existing(identity, "table", "ALTER TABLE", detail)) {
        failed.add(key);
        return;
      }
      const table = relations.get(key)!;
      const altered = alterTableModel(
        table,
        generated.get(key) ?? [],
        statement.actions,
        [...relations.values()],
        {
          ambiguousSeeds: ambiguousSeedMap(),
          events: declarationEvents,
          externals: resolutionExternals(),
          managedCaseKeys,
          position,
          recordUse: (table, columns) => recordUse(position, table, columns, true),
        },
        (code, message, column, missing) => report(identity, code, message, column, missing),
        rules,
      );
      if (altered === undefined) {
        failed.add(key);
        return;
      }
      // New column checks claim their names; dropped ones free theirs.
      const nameScope = rules.constraintNameScope;
      const scoped = (name: string) => JSON.stringify([nameScope.scope(identity), foldKey(name)]);
      const previous = nameScope.names(table).map(scoped);
      for (const name of previous) {
        constraintNames.delete(name);
      }
      const claimed = new Set<string>();
      for (const name of nameScope.names(altered.table)) {
        if (constraintNames.has(scoped(name)) || claimed.has(scoped(name))) {
          report(
            identity,
            "DuplicateConstraintName",
            `ALTER TABLE ${relationLabel(identity)}${detail}: constraint name ${name} is already used in ${nameScope.within} by a CHECK or FOREIGN KEY`,
          );
          for (const item of previous) {
            constraintNames.add(item);
          }
          failed.add(key);
          return;
        }
        claimed.add(scoped(name));
      }
      for (const name of claimed) {
        constraintNames.add(name);
      }
      relations.set(key, altered.table);
      if (altered.renames.size) {
        for (const [other, item] of relations) {
          if (other !== key) {
            relations.set(other, renameReferencedColumns(item, table, altered.renames));
          }
        }
      }
      generated.set(key, altered.live);
      origin.set(key, position);
    };

    /** Applies one pair of `RENAME TABLE`; `false`, after reporting why, when it cannot. */
    const renameOne = (from: TableIdentity, to: TableIdentity): boolean => {
      const verb = "RENAME TABLE";
      if (!existing(from, "table", verb)) {
        return false;
      }
      const what = `${verb} ${relationLabel(from)} TO ${relationLabel(to)}`;
      const local = (code: string, message: string) => {
        report(to, code, `${what}: ${message}`);
        return false;
      };
      if (
        to.schema !== undefined &&
        !database(
          to,
          to.schema,
          (declared) =>
            `${what}: database ${to.schema} is declared as ${declared}: the spellings differ only by case`,
          `${what}: database ${to.schema} is not declared by an earlier statement`,
        )
      ) {
        return false;
      }
      const source = tableKey(from);
      const target = tableKey(to);
      if (relations.has(target) || views.has(target)) {
        return local(
          "RelationNameCollision",
          `the name of a table or view of its database is taken`,
        );
      }
      const keyTo = relationCaseKey(to);
      const managed = relationCase.get(keyTo);
      // A table may change the case of its own name; an external table holding the case-key is
      // always a distinct identity, which that exception must not hide. The registry is only
      // read: a rename never mutates an external declaration. The external registry is read by
      // the fail-closed declaration key, so only proven ASCII case variants collide through it
      // (review turn 20, blocker 1).
      const other =
        managed !== undefined && keyTo !== relationCaseKey(from)
          ? managed
          : externalCaseCollision(externalDeclarationKey(to), to.name);
      if (other !== undefined) {
        return local(
          "CaseCollision",
          `relations ${other} and ${to.name} of one database differ only by case: their meaning depends on lower_case_table_names`,
        );
      }
      // A rename destination whose spelling no Unicode fold can compare with an external
      // declaration is refused with the dedicated diagnostic, never asserted as a case collision
      // and never left silent (review turn 20, blocker 1).
      const alias = unprovenDeclaration(
        to,
        externalDeclarations.map((item) => item.table.identity),
      );
      if (alias !== undefined) {
        return local(
          "UnprovenCaseAlias",
          `relations ${relationLabel(alias)} and ${relationLabel(to)} of one database may differ only by case: no Unicode fold is proven for non-ASCII spellings, so the possible alias is refused; write the exact stored spelling`,
        );
      }
      const table = relations.get(source)!;
      const renamed = renameTableModel(table, to, rules.renameRule);
      const live = generated.get(source) ?? [];
      const declaredAt = origin.get(source)!;
      const nameScope = rules.constraintNameScope;
      const at = [...relations.keys()].indexOf(source);
      removeRelation(from);
      const scope = nameScope.scope(to);
      for (const name of nameScope.names(renamed)) {
        const claimed = JSON.stringify([scope, foldKey(name)]);
        if (constraintNames.has(claimed)) {
          return local(
            "DuplicateConstraintName",
            `constraint name ${name} is already used in ${nameScope.within} by a CHECK or FOREIGN KEY`,
          );
        }
        constraintNames.add(claimed);
      }
      // The table keeps its position, and other tables' foreign keys follow it.
      const entries = [...relations];
      entries.splice(at, 0, [target, renamed]);
      relations = new Map(
        entries.map(([key, item]) => [key, renameReferences(item, from, to)] as const),
      );
      generated.set(target, live);
      origin.set(target, declaredAt);
      relationCase.set(relationCaseKey(to), to.name);
      failed.delete(target);
      return true;
    };

    // Pairs apply left to right, so a swap through a third name works; a failed one undoes all.
    const renameTable = (statement: RenameTable) => {
      const saved = {
        constraintNames: [...constraintNames],
        generated: [...generated],
        origin: [...origin],
        relationCase: [...relationCase],
        relations,
      };
      relations = new Map(relations);
      const pairs = statement.renames.map(
        (item) => [identityOf(item.from), identityOf(item.to)] as const,
      );
      if (pairs.every(([from, to]) => renameOne(from, to))) {
        return;
      }
      relations = saved.relations;
      constraintNames.clear();
      for (const name of saved.constraintNames) {
        constraintNames.add(name);
      }
      restore(generated, saved.generated);
      restore(origin, saved.origin);
      restore(relationCase, saved.relationCase);
      for (const identity of pairs.flat()) {
        failed.add(tableKey(identity));
      }
    };

    /** Locates the diagnostics reported since `from` at the statement `index`. */
    const locate = (from: number, index: number) => {
      for (let at = from; at < diagnostics.length; at += 1) {
        diagnostics[at] = { ...diagnostics[at]!, ...statementLocation(statements, index) };
      }
    };
    for (const [index, statement] of statements.entries()) {
      const before = diagnostics.length;
      position = index;
      managedCaseKeys = new Set(
        [...relations.values(), ...views.values()].map((item) =>
          externalReferencePartKey(item.identity),
        ),
      );
      switch (statement._tag) {
        case "AlterDatabase":
          alterDatabase(statement);
          break;
        case "AlterTable":
          alterTable(statement);
          break;
        case "CreateDatabase":
          createDatabase(statement);
          break;
        case "CreateIndex":
          createIndex(statement);
          break;
        case "CreateTable":
          createTable(statement);
          break;
        case "CreateView":
          createView(statement);
          break;
        case "DeclareExternalTable":
          declareExternalTable(statement);
          break;
        case "DropDatabase":
          dropDatabase(statement);
          break;
        case "DropTable":
          dropTable(statement);
          break;
        case "DropView":
          dropView(statement);
          break;
        case "RenameTable":
          renameTable(statement);
          break;
        case "Truncate":
        case "Delete":
        case "Insert": {
          if (data === undefined) {
            // No internal data handler: a hand-built data statement fails closed, its shape
            // validated before the target is read.
            const table = dataStatementTable(statement);
            report(
              table === undefined
                ? { name: dataStatementMeta[statement._tag].placeholder }
                : identityOf(table),
              NotModelledYet,
              `${dataStatementLabel(statement)}: data statements are not supported yet`,
            );
            break;
          }
          data(statement, index, {
            existing,
            externalsPresent: externalDeclarations.length > 0 || seedTables.length > 0,
            identityOf,
            relations,
            report,
          });
          break;
        }
        default: {
          // `statement` is `never` by the union here; hand-built tags outside it still arrive at
          // runtime. The public walk keeps its old unknown-tag default (nothing); the internal
          // replay fails closed through its data handler.
          if (data !== undefined) {
            data(statement as Statement | DataStatement, index, {
              existing,
              externalsPresent: externalDeclarations.length > 0 || seedTables.length > 0,
              identityOf,
              relations,
              report,
            });
          }
          break;
        }
      }
      locate(before, index);
    }
    for (const [key, table] of relations) {
      const before = diagnostics.length;
      checkFormDependence(
        table,
        generated.get(key) ?? [],
        (code, message) => report(table.identity, code, message),
        rules.usableKeyPart,
      );
      checkIndexTypes(table, (code, message) => report(table.identity, code, message), rules);
      locate(before, origin.get(key)!);
    }
    const managed: DatabaseSchema = {
      namespaces: [...namespaces.values()].map((item) => item.model),
      tables: [...relations.values()],
      ...(views.size ? { views: [...views.values()] } : {}),
    };
    // The result's externals (MYF-03 S4): the seeds visible at the end, in seed order, then the
    // authored declarations in document order — deterministic visible-seed then authored order.
    // The authored declarations alone are validated below, as before; a seed never causes a
    // diagnostic by existing.
    const authoredTables = externalDeclarations.map(({ table }) => table);
    const externalTables = [...visibleSeeds(), ...authoredTables];
    const result: DatabaseSchema = {
      ...managed,
      ...(externalTables.length ? { externals: { tables: externalTables } } : {}),
    };
    // The managed model is validated on its own, so no managed and external key can share an
    // origin. Undeclared namespaces are reported above, in statement order.
    for (const item of validateDatabase(managed, side)) {
      if (item.code === "UndeclaredNamespace") {
        continue;
      }
      const at = origin.get(tableKey(item.table));
      diagnostics.push(at === undefined ? item : { ...item, ...statementLocation(statements, at) });
    }
    if (externalDeclarations.length) {
      // The external tables are validated in a model of their own, whose diagnostics core emits
      // per declaration occurrence and in this order: a DuplicateExternal for every declaration
      // after the first of its key, an ExternalInManagedNamespace when the final namespaces hold
      // its database, and a DuplicateColumn for every column key the declaration repeats. The
      // queue mirrors that order, so each diagnostic is located at the occurrence that produced
      // it, even when a managed relation shares its key. A scope diagnostic already reported at
      // the declaration is skipped; any other is reworded with MySQL's database wording.
      const declared = new Set(
        (managed.namespaces ?? []).flatMap((namespace) =>
          namespace.identity.catalog === undefined ? [namespace.identity.name] : [],
        ),
      );
      // A database declared after the declaration — later in this document or in another document
      // of a combined schema — is caught here: the final namespaces are checked with the
      // fail-closed name relation, and a proven ASCII case variant is reported as a case mismatch
      // at the declaration, once per written name, unless the walk already reported it; a
      // non-ASCII pair no Unicode fold can compare is refused with the dedicated diagnostic
      // instead of asserting an unproven case relationship (review turn 20, blocker 1). An exact
      // spelling is left to the core check below.
      const finalNames = (managed.namespaces ?? []).flatMap((namespace) =>
        namespace.identity.catalog === undefined ? [namespace.identity.name] : [],
      );
      for (const occurrence of externalDeclarations) {
        const identity = occurrence.table.identity;
        const schema = identity.schema;
        if (schema === undefined || declared.has(schema) || externalCaseMismatch.has(schema)) {
          continue;
        }
        const spelled = finalNames.find((name) => compareNameParts(name, schema) !== "distinct");
        if (spelled !== undefined) {
          externalCaseMismatch.add(schema);
          const unproven = compareNameParts(spelled, schema) === "unproven";
          diagnostics.push({
            code: unproven ? "UnprovenCaseAlias" : "CaseMismatch",
            message: unproven
              ? `External table ${relationLabel(identity)} refers to database ${schema}, declared as ${spelled}: no Unicode fold is proven for their non-ASCII spellings, so the possible case alias is refused; write the exact stored spelling`
              : `External table ${relationLabel(identity)} refers to database ${schema}, declared as ${spelled}: the spellings differ only by case`,
            side,
            table: identity,
            ...statementLocation(statements, occurrence.position),
          });
        }
      }
      const queue: {
        readonly code: string;
        readonly column?: string;
        readonly position: number;
        readonly scopeReported: boolean;
      }[] = [];
      {
        const seen = new Set<string>();
        for (const occurrence of externalDeclarations) {
          const entry = (code: string, column?: string) =>
            queue.push({
              code,
              ...(column === undefined ? {} : { column }),
              position: occurrence.position,
              scopeReported: occurrence.scopeReported,
            });
          const id = tableKey(occurrence.table.identity);
          if (seen.has(id)) {
            entry("DuplicateExternal");
          }
          seen.add(id);
          const schema = occurrence.table.identity.schema;
          if (schema !== undefined && declared.has(schema)) {
            entry("ExternalInManagedNamespace");
          }
          const columns = new Set<string>();
          for (const column of occurrence.table.columns) {
            if (columns.has(column.key)) {
              entry("DuplicateColumn", column.key);
            }
            columns.add(column.key);
          }
        }
      }
      let cursor = 0;
      for (const item of validateDatabase(
        {
          externals: { tables: authoredTables },
          namespaces: managed.namespaces ?? [],
          tables: [],
        },
        side,
      )) {
        const expected = queue[cursor];
        if (
          expected !== undefined &&
          expected.code === item.code &&
          expected.column === item.column
        ) {
          cursor += 1;
          if (item.code === "ExternalInManagedNamespace") {
            if (expected.scopeReported) {
              continue;
            }
            diagnostics.push({
              ...item,
              message: externalScopeMessage(item.table),
              ...statementLocation(statements, expected.position),
            });
            continue;
          }
          diagnostics.push({ ...item, ...statementLocation(statements, expected.position) });
          continue;
        }
        // An emission the queue does not expect: keep it, located at the current occurrence when
        // one remains, so no diagnostic is lost.
        diagnostics.push(
          expected === undefined
            ? item
            : { ...item, ...statementLocation(statements, expected.position) },
        );
      }
    }
    return diagnostics.length
      ? Effect.fail(new SchemaDiffError({ diagnostics }))
      : Effect.sync(() => {
          // The uses are told only once the whole replay and its validation succeeded (MYF-03
          // S4; ADR 0038 Decision 1), and change neither the result nor the diagnostics.
          reportUses();
          return result;
        });
  });

/** Replaces the entries of a map. */
const restore = <K, V>(map: Map<K, V>, entries: readonly (readonly [K, V])[]): void => {
  map.clear();
  for (const [key, value] of entries) {
    map.set(key, value);
  }
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/**
 * Whether two models are equal, tables and namespaces in order and views by identity, since they
 * are written in dependency order. An empty index list is none.
 */
const sameModel = (model: DatabaseSchema, restored: DatabaseSchema): boolean => {
  // ADR 0020: an absent index options map and `{}` are the same value.
  const comparable = (table: DatabaseTable) => {
    const { indexes, ...rest } = table;
    return (indexes?.length
      ? {
          ...rest,
          indexes: indexes.map(({ options, ...index }) =>
            options === undefined || Object.keys(options).length === 0
              ? index
              : { ...index, options },
          ),
        }
      : rest) as unknown as SchemaValue;
  };
  const viewsOf = (schema: DatabaseSchema) =>
    (schema.views ?? [])
      // ADR 0020: an absent view options map and `{}` are the same value.
      .map(({ options, ...view }) => [tableKey(view.identity), view] as const)
      .toSorted(([a], [b]) => compareCodePoints(a, b)) as unknown as SchemaValue;
  // MYF-03 S3: externals are written in key order, the primary key first, so their comparator
  // canonicalizes exactly that ordering and nothing else — no changed column, key order or
  // arity, constraint, identity or option is hidden. The own-key allowlists are enforced by the
  // shape gate and the writer before this comparator ever runs.
  return (
    schemaValueEqual(
      (model.namespaces ?? []) as unknown as SchemaValue,
      (restored.namespaces ?? []) as unknown as SchemaValue,
    ) &&
    schemaValueEqual(model.tables.map(comparable), restored.tables.map(comparable)) &&
    schemaValueEqual(viewsOf(model), viewsOf(restored)) &&
    schemaValueEqual(comparableExternalTables(model), comparableExternalTables(restored))
  );
};

const schemaDocument = document(familyGrammar.schema, trivia);

/**
 * The case-aware scope diagnostics of a model's external tables against its managed namespaces
 * (MYF-03 S3 review turns 9-10, turn 20 blocker 1): an external table whose database no namespace
 * declares exactly, but one declares with a different spelling, is a `CaseMismatch` when the pair
 * is a proven ASCII case variant — the diagnostic the S2a walk reports at the written declaration,
 * once per written database spelling, in written order — and the dedicated `UnprovenCaseAlias`
 * when a non-ASCII pair no Unicode fold can compare, instead of asserting an unproven case
 * relationship.
 *
 * Only the external/namespace interaction is read. Catalogued namespaces take no part (an external
 * identity never carries a catalog), the first matching spelling wins as in the walk, and
 * duplicate or case-colliding managed namespaces are neither reported nor refused here — they
 * remain the managed checks' concern, so canonical's managed leniency is unchanged. An external
 * database no namespace declares at all remains allowed, and exact matches are the shared
 * gateway's `ExternalInManagedNamespace`, not this check's. Malformed managed entries are skipped,
 * never reported — `checkNamespaceShape` refuses them before any reader runs.
 *
 * Canonical runs this check before omitting a model's externals, which once dropped such tables
 * silently. fromSchema does not: its full encode/reparse walk already reports the same
 * diagnostics with all managed diagnostics, in its own channel and precedence, so the shared
 * gateway must not return these diagnostics early (review turn 10).
 */
const externalNamespaceCaseDiagnostics = (model: DatabaseSchema): readonly DiffDiagnostic[] => {
  const exact = new Set<string>();
  const names: string[] = [];
  for (const namespace of model.namespaces ?? []) {
    const identity: unknown = namespace.identity;
    if (
      !isRecord(identity) ||
      identity["catalog"] !== undefined ||
      typeof identity["name"] !== "string"
    ) {
      continue;
    }
    exact.add(identity["name"]);
    names.push(identity["name"]);
  }
  const reported = new Set<string>();
  const diagnostics: DiffDiagnostic[] = [];
  // Written order: the walk reports the mismatch at the first declaration of each written spelling.
  for (const table of orderExternalTables(model.externals?.tables ?? [])) {
    const schema = table.identity.schema;
    if (schema === undefined || exact.has(schema) || reported.has(schema)) {
      continue;
    }
    // The fail-closed name relation (review turn 20, blocker 1): a proven ASCII case variant is
    // a CaseMismatch, as the walk reports it; a non-ASCII pair no Unicode fold can compare is
    // refused with the dedicated diagnostic instead of asserting an unproven case relationship.
    const declared = names.find((name) => compareNameParts(name, schema) !== "distinct");
    if (declared === undefined) {
      continue;
    }
    reported.add(schema);
    const unproven = compareNameParts(declared, schema) === "unproven";
    diagnostics.push({
      code: unproven ? "UnprovenCaseAlias" : "CaseMismatch",
      message: unproven
        ? `External table ${relationLabel(table.identity)} refers to database ${schema}, declared as ${declared}: no Unicode fold is proven for their non-ASCII spellings, so the possible case alias is refused; write the exact stored spelling`
        : `External table ${relationLabel(table.identity)} refers to database ${schema}, declared as ${declared}: the spellings differ only by case`,
      side: "after",
      table: table.identity,
    });
  }
  return diagnostics;
};

/**
 * The case-aware external/namespace scope check as an Effect (MYF-03 S3 review turns 9-10): the
 * `CaseMismatch` diagnostics of `externalNamespaceCaseDiagnostics`, failed as a `SchemaDiffError`.
 * Canonical runs this before omitting a model's externals; fromSchema does not — its full
 * encode/reparse walk reports the same diagnostics with all managed diagnostics, in its own
 * channel and precedence.
 */
export const checkExternalNamespaceCases = (
  model: DatabaseSchema,
): Effect.Effect<void, SchemaDiffError> =>
  Effect.flatMap(
    Effect.sync(() => externalNamespaceCaseDiagnostics(model)),
    (diagnostics) =>
      diagnostics.length === 0 ? Effect.void : Effect.fail(new SchemaDiffError({ diagnostics })),
  );

/**
 * The external-reference diagnostics of a whole model (review turn 20, blocker 6): every managed
 * foreign key and view read resolved against the model's external tables with the SAME relation
 * the replay walk uses — an exact key resolves; a proven ASCII case variant is a `CaseMismatch`;
 * a pair no Unicode fold can compare is the dedicated `UnprovenCaseAlias`. Managed precedence is
 * the walk's guard: a reference that matches a managed relation or view exactly or on the
 * fail-closed part key stays on the managed path and is not read here, so canonical's
 * intentionally reduced purely managed checks are untouched. A reference that touches no external
 * at all produces no diagnostic — canonical's managed leniency is not tightened.
 *
 * Canonical runs this gate before omitting a model's externals, which once kept an aliased
 * reference silently; fromSchema does not — its full encode/reparse walk already reports these
 * diagnostics with all managed ones, in its own channel and precedence. Ill-typed identities are
 * skipped, never folded: the shape gates refuse them before any reader runs.
 */
const externalReferenceCaseDiagnostics = (model: DatabaseSchema): readonly DiffDiagnostic[] => {
  const byKey = new Map<string, DatabaseTable>();
  const byCaseKey = new Map<string, DatabaseTable>();
  const events: DeclarationEvent[] = [];
  for (const table of model.externals?.tables ?? []) {
    const identity: unknown = table.identity;
    if (!isRecord(identity) || typeof identity["name"] !== "string") {
      continue;
    }
    if (identity["schema"] !== undefined && typeof identity["schema"] !== "string") {
      continue;
    }
    const typed = identity as unknown as TableIdentity;
    const key = tableKey(typed);
    if (!byKey.has(key)) {
      byKey.set(key, table);
    }
    const folded = externalReferencePartKey(typed);
    if (!byCaseKey.has(folded)) {
      byCaseKey.set(folded, table);
    }
    events.push({ external: true, identity: typed, position: 0 });
  }
  const externals: VisibleExternals = { byCaseKey, byKey };
  const managedKeys = new Set<string>();
  const managedCaseKeys = new Set<string>();
  for (const relation of [...model.tables, ...(model.views ?? [])]) {
    const identity: unknown = relation.identity;
    if (!isRecord(identity) || typeof identity["name"] !== "string") {
      continue;
    }
    if (identity["schema"] !== undefined && typeof identity["schema"] !== "string") {
      continue;
    }
    const typed = identity as unknown as TableIdentity;
    managedKeys.add(tableKey(typed));
    managedCaseKeys.add(externalReferencePartKey(typed));
  }
  const diagnostics: DiffDiagnostic[] = [];
  /** The diagnostic of one reference, or `undefined` when it touches no external. */
  const referenceDiagnostic = (
    owner: TableIdentity,
    target: TableIdentity,
    wording: (declared: TableIdentity) => string,
    label: string,
  ): DiffDiagnostic | undefined => {
    if (target.schema === undefined) {
      return undefined; // unqualified references stay in the connection database, as in the walk
    }
    const key = tableKey(target);
    if (managedKeys.has(key) || managedCaseKeys.has(externalReferencePartKey(target))) {
      return undefined; // managed precedence, as the walk's guard gives it
    }
    if (byKey.has(key)) {
      return undefined; // an exact external reference resolves, as in the walk
    }
    const variant = caseVariantExternal(externals, target);
    if (variant !== undefined) {
      return {
        code: "CaseMismatch",
        message: wording(variant.identity),
        side: "after",
        table: owner,
      };
    }
    const alias = nonAsciiAliasCandidate(externals, events, target);
    if (alias !== undefined) {
      return {
        code: "UnprovenCaseAlias",
        message: `${label} ${nonAsciiAliasReason(alias, target)}`,
        side: "after",
        table: owner,
      };
    }
    return undefined;
  };
  for (const table of model.tables) {
    const label = relationLabel(table.identity);
    for (const constraint of table.constraints) {
      if (constraint.kind !== "ForeignKey") {
        continue;
      }
      const database: unknown = constraint.properties["database"];
      const name: unknown = constraint.properties["table"];
      if (typeof name !== "string" || (database !== undefined && typeof database !== "string")) {
        continue; // ill-typed: the writer refuses it with its own typed error
      }
      const target = relationIdentity(database as string | undefined, name);
      const diagnostic = referenceDiagnostic(
        table.identity,
        target,
        (declared) =>
          declared.schema !== target.schema
            ? `A foreign key of ${label} refers to database ${target.schema}, declared as ${declared.schema}: the spellings differ only by case`
            : `A foreign key of ${label} refers to table ${relationLabel(target)}, declared as ${declared.name}: the spellings differ only by case`,
        `A foreign key of ${label} refers to table ${relationLabel(target)}`,
      );
      if (diagnostic !== undefined) {
        diagnostics.push(diagnostic);
      }
    }
  }
  for (const view of model.views ?? []) {
    const label = relationLabel(view.identity);
    let reads: readonly TableIdentity[];
    try {
      reads = queryRelations(view.query as never);
    } catch {
      continue; // a malformed query reads nothing and is refused by its encoder
    }
    for (const target of reads) {
      if (typeof target?.name !== "string") {
        continue;
      }
      if (target.schema !== undefined && typeof target.schema !== "string") {
        continue;
      }
      const diagnostic = referenceDiagnostic(
        view.identity,
        target,
        (declared) =>
          declared.schema !== target.schema
            ? `A FROM table of view ${label} refers to database ${target.schema}, declared as ${declared.schema}: the spellings differ only by case`
            : `View ${label} reads ${relationLabel(target)}, declared as ${declared.name}: the spellings differ only by case`,
        `View ${label} reads ${relationLabel(target)}`,
      );
      if (diagnostic !== undefined) {
        diagnostics.push(diagnostic);
      }
    }
  }
  return diagnostics;
};

/**
 * The whole-model external-reference gate as an Effect (review turn 20, blocker 6): the
 * diagnostics of `externalReferenceCaseDiagnostics`, failed as a `SchemaDiffError`. Canonical
 * runs this before omitting a model's externals; fromSchema does not — its full encode/reparse
 * walk reports the same diagnostics with all managed diagnostics, in its own channel and
 * precedence.
 */
export const checkExternalReferenceCases = (
  model: DatabaseSchema,
): Effect.Effect<void, SchemaDiffError> =>
  Effect.flatMap(
    Effect.sync(() => externalReferenceCaseDiagnostics(model)),
    (diagnostics) =>
      diagnostics.length === 0 ? Effect.void : Effect.fail(new SchemaDiffError({ diagnostics })),
  );

/**
 * The declaration-alias diagnostics of a model's external tables against its managed tables and
 * views (review turn 22, item 2): EVERY external identity is compared with every managed table
 * and view identity by the shared full-identity rule (`unprovenDeclaration`) — a possible alias
 * (neither part proven distinct, at least one unproven) is refused with the dedicated diagnostic
 * instead of being silently omitted. Exact duplicates and proven ASCII pairs are not flagged
 * here — they are the registries' own checks — so canonical's managed leniency and its
 * pure-ASCII behavior are unchanged. Ill-typed identities are skipped, never compared; the shape
 * gates refuse them before any reader runs.
 *
 * Canonical runs this scan before omitting a model's externals: the shared gateway proves the
 * declarations in an external-only model, which cannot see the managed relations, and the
 * whole-model reference gate checks references, not declaration identities — so a hand-restored
 * managed/external declaration alias once dropped the external silently. fromSchema does not run
 * it — its full encode/reparse walk reports the same pairs at the declarations, in its own
 * channel and precedence.
 */
const externalDeclarationAliasDiagnostics = (model: DatabaseSchema): readonly DiffDiagnostic[] => {
  const managed = [...model.tables, ...(model.views ?? [])].flatMap((relation) => {
    const identity: unknown = relation.identity;
    if (!isRecord(identity) || typeof identity["name"] !== "string") {
      return [];
    }
    if (identity["schema"] !== undefined && typeof identity["schema"] !== "string") {
      return [];
    }
    return [identity as unknown as TableIdentity];
  });
  const diagnostics: DiffDiagnostic[] = [];
  for (const table of orderExternalTables(model.externals?.tables ?? [])) {
    const identity: unknown = table.identity;
    if (!isRecord(identity) || typeof identity["name"] !== "string") {
      continue;
    }
    if (identity["schema"] !== undefined && typeof identity["schema"] !== "string") {
      continue;
    }
    const typed = identity as unknown as TableIdentity;
    const alias = unprovenDeclaration(typed, managed);
    if (alias !== undefined) {
      diagnostics.push({
        code: "UnprovenCaseAlias",
        message: `External table ${relationLabel(typed)} may alias the managed relation ${relationLabel(alias)}: no Unicode fold is proven for their non-ASCII spellings, so the possible alias is refused; write the exact stored spelling`,
        side: "after",
        table: typed,
      });
    }
  }
  return diagnostics;
};

/**
 * The declaration-alias scan as an Effect (review turn 22, item 2): the diagnostics of
 * `externalDeclarationAliasDiagnostics`, failed as a `SchemaDiffError`. Canonical runs this
 * before omitting a model's externals; fromSchema does not — its full encode/reparse walk
 * reports the same pairs at the declarations, in its own channel and precedence.
 */
export const checkExternalDeclarationAliases = (
  model: DatabaseSchema,
): Effect.Effect<void, SchemaDiffError> =>
  Effect.flatMap(
    Effect.sync(() => externalDeclarationAliasDiagnostics(model)),
    (diagnostics) =>
      diagnostics.length === 0 ? Effect.void : Effect.fail(new SchemaDiffError({ diagnostics })),
  );

/**
 * The shared external-validation gateway (MYF-03 S3 review): everything that must hold of a
 * model's externals before anything writes or omits them, in one place for `fromSchema` and the
 * canonical model alike.
 *
 * - the defensive shape gate (`checkExternalShape`), so no core traversal can defect on a
 *   JSON-restored model — every malformed input fails as an `EncodeError`;
 * - the unsupported external objects — enums, comments, extensions, functions — refused by name,
 *   with the standing messages, over an external-only model so the collectors read nothing else;
 * - the declarations themselves, strictly validated and in canonical order (`externalStatements`);
 * - core's diagnostics over an external-only validation model — namespaces retained for the
 *   managed-scope check, managed tables and views excluded so canonical managed normalization is
 *   not tightened — with managed-namespace diagnostics left to the caller's whole-model check;
 * - the proof: the declarations encoded, reparsed, walked (`toSchema`, so the MySQL walk
 *   diagnostics fire) and compared against the input through the shared comparator, so no value
 *   is dropped or normalized silently.
 *
 * A closed profile stops after the writer: its caller refuses the declarations by name, so the
 * diagnostics and the proof — which a closed profile would refuse anyway — do not run. The
 * case-aware external/namespace scope check is deliberately not here: fromSchema's full walk
 * reports those diagnostics with all managed ones, and canonical runs the limited check itself
 * before omission (review turn 10).
 */
export const externalDeclarations = (
  rules: ModelRules,
  model: DatabaseSchema,
): Effect.Effect<readonly DeclareExternalTable[], EncodeError | SchemaDiffError> =>
  Effect.gen(function* () {
    yield* checkExternalShape(model);
    // The managed-namespace shape guard runs before every collector that reads namespaces,
    // phase D's `validateDatabase` included (MYF-03 S3 review turn 10).
    yield* checkNamespaceShape(model);
    // The external-only model the collectors read: nothing managed, so their labels and messages
    // are exactly the standing ones.
    const externalOnly: DatabaseSchema = {
      tables: [],
      ...(model.externals === undefined ? {} : { externals: model.externals }),
    };
    const enums = enumObjects(externalOnly);
    if (enums.length) {
      return yield* refuse(
        enums
          .map(
            (item) =>
              `UnsupportedEnum: ${item.label} cannot be written: the ${rules.subsetName} subset has no enum types yet`,
          )
          .join("; "),
      );
    }
    const comments = commentObjects([externalOnly]);
    if (comments.length) {
      return yield* refuse(
        comments
          .map(
            (item) =>
              `UnsupportedComment: ${item.label}: comments are not supported in ${rules.subsetName} yet`,
          )
          .join("; "),
      );
    }
    const extensions = extensionObjects(externalOnly);
    if (extensions.length) {
      return yield* refuse(
        extensions
          .map(
            (item) =>
              `Extension ${item.name} cannot be written: the ${rules.subsetName} subset has no extensions yet`,
          )
          .join("; "),
      );
    }
    const declarations = yield* externalStatements(model, rules);
    // ADR 0024: every external object but a table is refused by name, never written without it.
    const tables = new Set((externalOnly.externals?.tables ?? []).map(({ identity }) => identity));
    const unsupported = externalObjects(externalOnly).filter(
      ({ identity }) => !tables.has(identity),
    );
    if (unsupported.length) {
      return yield* refuse(
        unsupported
          .map(
            (item) =>
              `${item.label} cannot be written: the ${rules.subsetName} subset has no ${item.function === undefined ? "such external objects" : "external functions"} yet`,
          )
          .join("; "),
      );
    }
    if (declarations.length === 0 || !rules.supportsExternalTables) {
      return declarations;
    }
    // Core's diagnostics over the externals alone: namespaces retained for the managed-scope
    // check, managed tables and views excluded. Duplicate namespaces are a managed concern and
    // stay with the caller's whole-model validation.
    const diagnostics = validateDatabase(
      {
        namespaces: model.namespaces ?? [],
        tables: [],
        ...(model.externals === undefined ? {} : { externals: model.externals }),
      },
      "after",
    ).filter((item) => item.code !== "DuplicateNamespace");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    // The proof: encode, reparse, walk, and read the externals back as themselves.
    const text = yield* schemaDocument
      .encode(declarations)
      .pipe(
        Effect.catchDefect(() =>
          refuse("Invalid constraint, expression or name in database model"),
        ),
      );
    const decoded = yield* schemaDocument
      .decode(text)
      .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
    const remodeled = yield* toSchema(rules, decoded).pipe(
      Effect.mapError((error) => new EncodeError({ message: error.message })),
    );
    if (!schemaValueEqual(comparableExternalTables(model), comparableExternalTables(remodeled))) {
      return yield* refuse(
        "Database model contains values that the server does not represent as given",
      );
    }
    return declarations;
  });

/**
 * Writes a model back as MySQL statements, including a JSON-restored one: `CREATE DATABASE` for
 * every namespace, then the external table declarations in canonical order (MYF-03 S3), then
 * every table, each with both `CHARACTER SET` and `COLLATE` wherever the model has them, then
 * every view in dependency order. Values the subset cannot write (catalogs, unknown options,
 * non-canonical or unsupported charsets, constraint kinds, key parts, undeclared databases, view
 * cycles, triggers, external functions, and external tables under a closed profile) fail
 * with `EncodeError`, as does any model that does not read back as itself; an invalid model
 * fails with the `SchemaDiffError` of `validateDatabase`.
 */
const fromSchema = (
  rules: ModelRules,
  model: DatabaseSchema,
): Effect.Effect<readonly Statement[], EncodeError | SchemaDiffError> =>
  Effect.gen(function* () {
    if (!Array.isArray(model.namespaces)) {
      return yield* refuse("A database model of the subset declares its namespaces");
    }
    if (!Array.isArray(model.tables)) {
      return yield* refuse("Database model contains malformed tables");
    }
    const virtualTables = virtualTableObjects(model);
    if (virtualTables.length) {
      return yield* refuse(virtualTablesUnsupported(virtualTables, rules.subsetName));
    }
    // The defensive shape gate runs before every core traversal below, none of which may defect
    // on a JSON-restored model's externals (MYF-03 S3 review).
    yield* checkExternalShape(model);
    // The managed-namespace shape guard runs before every managed collector below — the comment
    // traversal first — so a JSON-restored namespace entry fails as an EncodeError, never a
    // defect (MYF-03 S3 review turn 10).
    yield* checkNamespaceShape(model);
    // ADR 0022: sequences are refused by name, never written without them.
    if (model.sequences?.length) {
      return yield* refuse(
        model.sequences
          .map(
            (item) =>
              `Sequence ${[item.identity.catalog, item.identity.schema, item.identity.name]
                .filter((part) => part !== undefined)
                .join(".")} cannot be written: the subset has no sequences`,
          )
          .join("; "),
      );
    }
    // ADR 0023: functions are refused by name, never written without them.
    if (model.functions?.length) {
      return yield* refuse(
        model.functions
          .map(
            (item) =>
              `Function ${functionLabel(item)} cannot be written: the MySQL subset has no functions yet`,
          )
          .join("; "),
      );
    }
    // ADR 0028: enum types are refused by name; inline `enum` columns are data types.
    const enums = enumObjects(model);
    if (enums.length) {
      return yield* refuse(
        enums
          .map(
            (item) =>
              `UnsupportedEnum: ${item.label} cannot be written: the ${rules.subsetName} subset has no enum types yet`,
          )
          .join("; "),
      );
    }
    // ADR 0029: comments are refused by name, never written without them.
    const comments = commentObjects([model]);
    if (comments.length) {
      return yield* refuse(
        comments
          .map(
            (item) =>
              `UnsupportedComment: ${item.label}: comments are not supported in ${rules.subsetName} yet`,
          )
          .join("; "),
      );
    }
    // ADR 0061 Decision 2.1: event triggers are refused by name, never written without them.
    if (model.eventTriggers?.length) {
      return yield* refuse(
        model.eventTriggers
          .map(
            (item) =>
              `Event trigger ${item.name} cannot be written: the ${rules.subsetName} subset has no event triggers`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: languages, transforms, access methods and conversions are refused by name.
    if (model.languages?.length) {
      return yield* refuse(
        model.languages
          .map(
            (item) =>
              `Language ${item.name} cannot be written: the ${rules.subsetName} subset has no procedural languages`,
          )
          .join("; "),
      );
    }
    if (model.transforms?.length) {
      return yield* refuse(
        model.transforms
          .map(
            (item) =>
              `Transform for ${JSON.stringify(item.type)} language ${item.language} cannot be written: the ${rules.subsetName} subset has no transforms`,
          )
          .join("; "),
      );
    }
    if (model.accessMethods?.length) {
      return yield* refuse(
        model.accessMethods
          .map(
            (item) =>
              `Access method ${item.name} cannot be written: the ${rules.subsetName} subset has no access methods`,
          )
          .join("; "),
      );
    }
    if (model.conversions?.length) {
      return yield* refuse(
        model.conversions
          .map(
            (item) =>
              `Conversion ${item.name} cannot be written: the ${rules.subsetName} subset has no conversions`,
          )
          .join("; "),
      );
    }
    if (model.privileges?.length) {
      return yield* refuse(`Database model declares privileges unsupported by ${rules.subsetName}`);
    }
    if (model.defaultPrivileges?.length) {
      return yield* refuse(
        `Database model declares default privileges unsupported by ${rules.subsetName}`,
      );
    }
    // ADR 0073 Decision 13.6: security labels are refused by their object.
    const labels = securityLabelObjects([model]);
    if (labels.length) {
      return yield* refuse(
        labels
          .map(
            (item) =>
              `Security label on ${item.description} cannot be written: the ${rules.subsetName} subset has no security labels yet; remove it`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: publications and subscriptions are refused by name.
    if (model.publications?.length) {
      return yield* refuse(
        model.publications
          .map(
            (item) =>
              `Publication ${item.name} cannot be written: the ${rules.subsetName} subset has no publications yet; remove it`,
          )
          .join("; "),
      );
    }
    const members = publicationMemberObjects([model]);
    if (members.length) {
      return yield* refuse(
        members
          .map(
            (item) =>
              `Member ${publicationMemberLabel(item)} of publication ${item.publication} cannot be written: the ${rules.subsetName} subset has no publications yet; remove it`,
          )
          .join("; "),
      );
    }
    if (model.subscriptions?.length) {
      return yield* refuse(
        model.subscriptions
          .map(
            (item) =>
              `Subscription ${item.name} cannot be written: the ${rules.subsetName} subset has no subscriptions yet; remove it`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: operators and casts are refused by name.
    if (model.operators?.length) {
      return yield* refuse(
        model.operators
          .map(
            (item) =>
              `Operator ${operatorLabel(item)} cannot be written: the ${rules.subsetName} subset has no operators`,
          )
          .join("; "),
      );
    }
    if (model.casts?.length) {
      return yield* refuse(
        model.casts
          .map(
            (item) =>
              `Cast from type ${JSON.stringify(item.source)} to type ${JSON.stringify(item.target)} cannot be written: the ${rules.subsetName} subset has no casts`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: operator families are refused by name.
    if (model.operatorFamilies?.length) {
      return yield* refuse(
        model.operatorFamilies
          .map(
            (item) =>
              `Operator family ${operatorFamilyLabel(item)} cannot be written: the ${rules.subsetName} subset has no operator families`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: foreign data is refused by name.
    if (model.foreignData?.length) {
      return yield* refuse(
        model.foreignData
          .map(
            (item) =>
              `${foreignDataLabel(item)} cannot be written: the ${rules.subsetName} subset has no foreign data yet; remove it`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: text search objects are refused by name.
    if (model.textSearch?.length) {
      return yield* refuse(
        model.textSearch
          .map(
            (item) =>
              `${textSearchLabel(item).replace("text search", "Text search")} cannot be written: the ${rules.subsetName} subset has no text search objects yet; remove it`,
          )
          .join("; "),
      );
    }
    // ADR 0061 Decision 2.1: rules are refused by name, never written without them.
    if (model.rules?.length) {
      return yield* refuse(
        model.rules
          .map(
            (item) =>
              `Rule ${item.name} on ${item.target.name} cannot be written: the ${rules.subsetName} subset has no rules`,
          )
          .join("; "),
      );
    }
    // ADR 0061 Decision 2.1: policies are refused by name, never written without them.
    if (model.policies?.length) {
      return yield* refuse(
        model.policies
          .map(
            (item) =>
              `Policy ${item.name} on ${item.target.name} cannot be written: the ${rules.subsetName} subset has no policies`,
          )
          .join("; "),
      );
    }
    // ADR 0061 Decision 14: extended statistics are refused by name, never written without them.
    if (model.statistics?.length) {
      return yield* refuse(
        model.statistics
          .map(
            (item) =>
              `Statistics ${item.name} on ${item.target.name} cannot be written: the ${rules.subsetName} subset has no extended statistics`,
          )
          .join("; "),
      );
    }
    // ADR 0026: extensions are refused by name, never written without them.
    const extensions = extensionObjects(model);
    if (extensions.length) {
      return yield* refuse(
        extensions
          .map(
            (item) =>
              `Extension ${item.name} cannot be written: the ${rules.subsetName} subset has no extensions yet`,
          )
          .join("; "),
      );
    }
    // MYF-03 S3: the shared external-validation gateway — unsupported objects refused by name,
    // the declarations strictly validated and proven by encode, reparse, walk and comparison.
    // A closed profile refuses the declarations by name here, as its model refuses their
    // declarations; an open profile writes them.
    const declarations = yield* externalDeclarations(rules, model);
    if (declarations.length && !rules.supportsExternalTables) {
      return yield* refuse(
        declarations
          .map(
            ({ database, name }) =>
              `External table ${database}.${name} cannot be written: the ${rules.subsetName} subset has no external objects yet`,
          )
          .join("; "),
      );
    }
    if (model.triggers?.length) {
      return yield* refuse("Database model contains triggers, which the subset does not support");
    }
    if (model.views !== undefined && !Array.isArray(model.views)) {
      return yield* refuse("Database model contains malformed views");
    }
    const databases = yield* Effect.forEach(model.namespaces, (namespace) =>
      namespaceStatement(namespace, rules.charsets),
    );
    const declared = new Set(databases.map((item) => item.name));
    const tables = yield* Effect.forEach(model.tables, (table) =>
      tableSyntax(table, declared, rules.charsets, rules.indexTypes),
    );
    const views = yield* viewsInDependencyOrder(
      yield* Effect.forEach(model.views ?? [], (view) => viewSyntax(view, declared)),
    );
    const diagnostics = validateDatabase(model, "after");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    // The external declarations follow the databases and precede the managed tables and views,
    // so a reparse resolves the references to them in source order (MYF-03 S2b). Their databases
    // need not be declared, and no managed check reads them.
    const statements: readonly Statement[] = [...databases, ...declarations, ...tables, ...views];
    // Encoding and reparsing validate the asserted ASTs; the model of the result must be the
    // input, so no value is dropped or normalized silently.
    const text = yield* schemaDocument
      .encode(statements)
      .pipe(
        Effect.catchDefect(() =>
          refuse("Invalid constraint, expression or name in database model"),
        ),
      );
    const decoded = yield* schemaDocument
      .decode(text)
      .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
    const restored = yield* toSchema(rules, decoded).pipe(
      Effect.mapError((error) => new EncodeError({ message: error.message })),
    );
    if (!sameModel(model, restored)) {
      return yield* refuse(
        "Database model contains values that the server does not represent as given",
      );
    }
    return decoded;
  });

/** MySQL's model: `mysqlModel()` (ADR 0009 Decisions 3, 5 and 6). */
const mysql = mysqlModel();

/** See `toSchema`: MySQL's profile. */
export const toDatabaseSchema: MysqlModel["toDatabaseSchema"] = mysql.toDatabaseSchema;

/** MySQL's normal form (`model/normal-form.ts`). */
export const normalizeSchema: MysqlModel["normalizeSchema"] = mysql.normalizeSchema;

/** See `fromSchema`: MySQL's profile. */
export const fromDatabaseSchema: MysqlModel["fromDatabaseSchema"] = mysql.fromDatabaseSchema;

/**
 * Internal (MYF-05 restricted slice), not re-exported by the package index: the schema walk with
 * a data handler, for the internal data replay (`data-replay.ts`). MySQL's own profile, so the
 * model the replay proves is exactly the public one; the public `toDatabaseSchema` is unchanged
 * and passes no handler. The walk receives a FRESH options object holding only the external seed:
 * a full `ReplayOptions` variable is structurally assignable to the narrowed parameter type, so
 * forwarding the original object would let its `onDataStatement`/`onExternalUse` callbacks ride
 * along and fire in the walk at runtime. The copy is the runtime isolation — no public callback
 * can be invoked through this entry, whatever object the caller passed.
 */
export const replayDataSchema = (
  statements: readonly (Statement | DataStatement)[],
  data: MysqlDataHandler,
  side: Side = "after",
  options: Pick<ReplayOptions, "externals"> = {},
): Effect.Effect<DatabaseSchema, SchemaDiffError> =>
  toSchema(
    modelRules({ ...mysqlModelProfile }),
    statements,
    side,
    options.externals === undefined ? {} : { externals: options.externals },
    data,
  );
