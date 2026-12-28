import { Data, Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import {
  accessMethodObjects,
  castObjects,
  commentObjects,
  conversionObjects,
  tableKey as databaseTableKey,
  declaresDefaultPrivileges,
  enumObjects,
  eventTriggerObjects,
  extensionObjects,
  externalObjects,
  fillPoint,
  foreignDataLabel,
  foreignDataObjects,
  functionLabel,
  languageObjects,
  operatorFamilyLabel,
  operatorFamilyObjects,
  operatorLabel,
  operatorObjects,
  pairedColumns,
  policyObjects,
  privilegeObjects,
  procedureMembers,
  publicationMemberLabel,
  publicationMemberObjects,
  publicationObjects,
  ruleObjects,
  securityLabelObjects,
  statisticsObjects,
  subscriptionObjects,
  temporaryName,
  textSearchLabel,
  textSearchObjects,
  transformObjects,
} from "@uncutsql/core";
import type {
  DatabaseMigration,
  DatabaseSchema,
  DatabaseVirtualTable,
  SchemaDiffError,
} from "@uncutsql/core";

import { requiresRebuild, unsupportedColumn } from "./add-column.ts";
import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import type { CreateIndex } from "./codecs/create-index/create-index-rule.ts";
import type { CreateTable } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import type { CreateTrigger } from "./codecs/create-trigger/create-trigger-rule.ts";
import type { CreateView } from "./codecs/create-view/create-view-rule.ts";
import type { CreateVirtualTable } from "./codecs/create-virtual-table.ts";
import type { TableOption } from "./codecs/table-options.ts";
import { sqliteModel } from "./database.ts";
import type { SqliteModel, SqliteModelObject } from "./database.ts";
import { expandTable, fillLine, migratedOf, placeViews, relaxedTable } from "./phases.ts";
import type { TableExpansion } from "./phases.ts";
import { planDeclarations } from "./plan-declarations.ts";
import { resolveProcedures } from "./procedures.ts";
import { codecsOf, defaultCodecs } from "./profile-codecs.ts";
import type { ProfileCodecs, SqliteProfileGrammar } from "./profile-codecs.ts";
import {
  copyGuardSelect,
  countRecordSelect,
  dropGuardSelect,
  encodeRebuild,
  foreignKeyCheckSelect,
  qualifiedTable,
  rebuildCopy,
  rebuildSteps,
  rowCountRecord,
  sqlString,
  viewCheckSelect,
} from "./rebuild.ts";
import type { RebuildConversion, RebuildTableOperation } from "./rebuild.ts";
import type { TableIdentity } from "./schema-identity.ts";
import { foldIdentifier, tableIdentity, tableKey } from "./schema-identity.ts";
import { conversionDomain, typeChange, unsupportedTypeChange } from "./type-change.ts";
import { planViewOperations } from "./views.ts";
import { virtualTableSupport } from "./virtual-changes.ts";
import type { VirtualCopy } from "./virtual-changes.ts";
import {
  contentKey,
  keptReaders,
  orderCreations,
  orderVirtualDrops,
  orderVirtualRenames,
  virtualChanges,
  virtualIdentity,
  virtualKeys,
} from "./virtual-lowering.ts";
import type { VirtualCreation } from "./virtual-lowering.ts";
import { externalContent, renamedVirtualTable } from "./virtual-tables.ts";

export type MigrationOperation =
  | { readonly _tag: "DropTrigger"; readonly owner: TableIdentity; readonly table: TableIdentity }
  | {
      readonly _tag: "CreateTrigger";
      readonly definition: CreateTrigger;
      readonly table: TableIdentity;
    }
  | { readonly _tag: "DropView"; readonly table: TableIdentity }
  | { readonly _tag: "VerifyView"; readonly table: TableIdentity }
  | { readonly _tag: "CreateView"; readonly definition: CreateView; readonly table: TableIdentity }
  | {
      readonly _tag: "CheckDrop";
      readonly column?: string;
      /** The shadow record that counts the rows of a table that SQLite cannot scan. */
      readonly record?: {
        readonly column: string;
        readonly id: number;
        readonly table: TableIdentity;
      };
      readonly scratch: TableIdentity;
      readonly table: TableIdentity;
    }
  | {
      readonly _tag: "CreateVirtualTable";
      readonly definition: CreateVirtualTable;
      readonly table: TableIdentity;
    }
  /** The FTS command that re-reads the external content. */
  | { readonly _tag: "RebuildVirtualTable"; readonly table: TableIdentity }
  /** Creates the replacement under `temporaryName`, copies the rows and takes the table's name. */
  | {
      readonly _tag: "CopyVirtualTable";
      readonly copy: VirtualCopy;
      readonly definition: CreateVirtualTable;
      /** The scratch table of the guard, present with `copy.converted`. */
      readonly scratch?: TableIdentity;
      readonly table: TableIdentity;
      readonly temporaryName: string;
    }
  | {
      readonly _tag: "CreateIndex";
      readonly definition: CreateIndex;
      readonly table: TableIdentity;
    }
  | { readonly _tag: "DropIndex"; readonly index: TableIdentity; readonly table: TableIdentity }
  | { readonly _tag: "RenameTable"; readonly table: TableIdentity; readonly target: string }
  | {
      readonly _tag: "RenameColumn";
      readonly column: string;
      readonly table: TableIdentity;
      readonly target: string;
    }
  | RebuildTableOperation
  | { readonly _tag: "CreateTable"; readonly definition: CreateTable }
  | { readonly _tag: "DropTable"; readonly table: TableIdentity }
  | {
      readonly _tag: "AddColumn";
      readonly column: ColumnDefinition;
      /** Added before the fill of a draft, which also allows generated columns. */
      readonly relaxed?: true;
      readonly table: TableIdentity;
    };

export interface MigrationDiagnostic {
  readonly code:
    | "UnsupportedRowCopy"
    | "RetainedForeignKey"
    | "ForeignKeyCycle"
    | "UnsupportedNamespace"
    | "UnsupportedTypeObject"
    | "UnsupportedSequence"
    | "UnsupportedFunction"
    | "UnsupportedComment"
    | "UnsupportedEnum"
    | "UnsupportedEventTrigger"
    | "UnsupportedLanguage"
    | "UnsupportedTransform"
    | "UnsupportedAccessMethod"
    | "UnsupportedConversion"
    | "UnsupportedPublication"
    | "UnsupportedSecurityLabel"
    | "UnsupportedSubscription"
    | "UnsupportedOperator"
    | "UnsupportedCast"
    | "UnsupportedOperatorFamily"
    | "UnsupportedTextSearch"
    | "UnsupportedForeignData"
    | "UnsupportedRule"
    | "UnsupportedPolicy"
    | "UnsupportedStatistics"
    | "UnsupportedExtension"
    | "UnsupportedExternal"
    | "UnsupportedTypeChange"
    | "UnresolvedTypeChange"
    | "UnsupportedColumnAddition"
    | "UnsatisfiableOrder"
    | "TemporaryNameCollision";
  readonly column?: string;
  readonly message: string;
  readonly table: TableIdentity;
}

export class MigrationPlanError extends Data.TaggedError("MigrationPlanError")<{
  readonly diagnostics: readonly MigrationDiagnostic[];
}> {
  override get message(): string {
    return this.diagnostics.map((item) => `${tableKey(item.table)}: ${item.message}`).join("\n");
  }
}

export interface MigrationWarning {
  /** `TableCopy` names a table whose rows a `"closure"` rebuild or a virtual table's `copy` copies. */
  readonly code: "TableDataLoss" | "ColumnDataLoss" | "TableCopy";
  readonly message: string;
  readonly table: TableIdentity;
}

export interface MigrationPlan {
  /**
   * Present with a `migrate` answer (ADR 0047) or `DatabaseMigration.carry` (ADR 0050): the first
   * `expand` operations run before the fill, the others after it, and `subjects` are the comment
   * lines of the fill.
   */
  readonly fill?: { readonly expand: number; readonly subjects: readonly string[] };
  readonly guardTable?: TableIdentity;
  readonly operations: readonly MigrationOperation[];
  readonly warnings: readonly MigrationWarning[];
}

const references = (table: CreateTable): readonly TableIdentity[] => {
  const schema = tableIdentity(table).schema;
  const names = [
    ...table.columns.flatMap((column) =>
      column.constraints.flatMap((constraint) =>
        constraint._tag === "References" ? [constraint.references.table] : [],
      ),
    ),
    ...table.tableConstraints.flatMap((constraint) =>
      constraint._tag === "ForeignKey" ? [constraint.references.table] : [],
    ),
  ];
  return names.map((name) => ({ name: foldIdentifier(name), schema }));
};

/**
 * The script fields of `sqliteLowering` (ADR 0016 Decision 2). Each is named after what it
 * controls; the defaults give SQLite's script.
 */
export interface SqliteLoweringProfile {
  /** The verb of the guard and row-copy inserts. A plain `INSERT` aborts only the statement. */
  readonly abortStatement: "INSERT OR ROLLBACK" | "INSERT";
  /**
   * `"transaction"` wraps the body in `BEGIN`/`COMMIT`, plus the `foreign_keys` pragmas around
   * rebuilds. `"none"` writes only the warning lines and the body; the executor owns atomicity.
   */
  readonly envelope: "transaction" | "none";
  /**
   * How a rebuild keeps referencing tables valid. `"disableForeignKeys"`: the envelope disables
   * foreign keys around it. `"closure"`: every table that references a rebuilt table, transitively,
   * is rebuilt with it through temporary names, with foreign keys enabled.
   */
  readonly referencedRebuild: "disableForeignKeys" | "closure";
  /** The schema of the scratch tables (`__uncutsql_migration_guard`, `__uncutsql_drop_guard`). */
  readonly scratchSchema: "temp" | "main";
}

/** The functions of a lowering profile. */
export interface SqliteLowering {
  /** Writes a plan as a script in the profile's format. */
  readonly encodeMigration: (plan: MigrationPlan) => Effect.Effect<string, EncodeError>;
  /** Lowers caller-supplied logical procedures; comparison and planning belong to the caller. */
  readonly lowerMigration: (
    procedures: DatabaseMigration,
    previous: DatabaseSchema,
    next: DatabaseSchema,
  ) => Effect.Effect<MigrationPlan, SchemaDiffError | EncodeError | MigrationPlanError>;
}

export const sqliteLoweringProfile: SqliteLoweringProfile = {
  abortStatement: "INSERT OR ROLLBACK",
  envelope: "transaction",
  referencedRebuild: "disableForeignKeys",
  scratchSchema: "temp",
};

const allowed: { readonly [K in keyof SqliteLoweringProfile]: readonly string[] } = {
  abortStatement: ["INSERT OR ROLLBACK", "INSERT"],
  envelope: ["transaction", "none"],
  referencedRebuild: ["disableForeignKeys", "closure"],
  scratchSchema: ["temp", "main"],
};

/**
 * The model and grammar fields of `sqliteLowering` (ADR 0017 Decision 4): the model reads the
 * previous and desired database models back as statements, and the grammar's codecs write the
 * script. Give both for a grammar with other option words; the defaults are SQLite's.
 */
export interface SqliteLoweringSources<Option extends string = TableOption> {
  readonly grammar: SqliteProfileGrammar<Option>;
  readonly model: SqliteModel<Option>;
}

/** The fields of `sqliteLowering`: the script fields and the model and grammar, each optional. */
export type SqliteLoweringOptions<Option extends string = TableOption> =
  Partial<SqliteLoweringProfile> & Partial<SqliteLoweringSources<Option>>;

/** What the planner and the writer read with, once the profile is resolved. */
interface Sources {
  readonly codecs: ProfileCodecs;
  readonly model: Pick<SqliteModel<string>, "fromDatabaseSchema">;
}

const defaultSources: Sources = { codecs: defaultCodecs, model: sqliteModel() };

/** The lowering of a complete profile, without the profile checks of `sqliteLowering`. */
export const loweringOf = (
  profile: SqliteLoweringProfile,
  sources: Sources = defaultSources,
): SqliteLowering => ({
  encodeMigration: (plan) => encodeMigrationOf(profile, sources.codecs, plan),
  lowerMigration: (procedures, previous, next) =>
    lowerMigrationOf(profile, sources.model, procedures, previous, next),
});

/**
 * The lowering of a profile: each field given replaces the default of `sqliteLoweringProfile`,
 * and `model` and `grammar` replace SQLite's default model and grammar. The exported
 * `lowerMigration` and `encodeMigration` are `sqliteLowering()`'s. Throws a `TypeError` for an
 * unknown field value, and for `envelope: "none"` without `referencedRebuild: "closure"`, the
 * rebuild strategy that keeps foreign keys enabled.
 */
export const sqliteLowering = <Option extends string = TableOption>(
  options: SqliteLoweringOptions<Option> = {},
): SqliteLowering => {
  const { grammar, model, ...profile } = options;
  const complete = { ...sqliteLoweringProfile, ...profile };
  for (const key of Object.keys(allowed) as (keyof SqliteLoweringProfile)[]) {
    if (!allowed[key].includes(complete[key])) {
      // oxlint-disable-next-line workspace/no-throw -- profile factory, called at module load with code-authored dialect profiles; the profile type already excludes unknown values
      throw new TypeError(`Unknown SQLite lowering ${key}: ${JSON.stringify(complete[key])}`);
    }
  }
  if (complete.envelope === "none" && complete.referencedRebuild !== "closure") {
    // oxlint-disable-next-line workspace/no-throw -- profile factory, called at module load with code-authored dialect profiles; a bad combination is a bug in the dialect
    throw new TypeError(
      'SQLite lowering envelope "none" requires referencedRebuild "closure": without the envelope, nothing disables foreign keys around a rebuild',
    );
  }
  return loweringOf(complete, {
    codecs: grammar === undefined ? defaultCodecs : codecsOf(grammar),
    // Past the profile boundary, option words are opaque strings.
    model: (model as Sources["model"] | undefined) ?? defaultSources.model,
  });
};

/**
 * Orders the rebuilds of a closure parents first, in the slots they occupy, and points each
 * replacement at the temporary names of the closure tables it references. A table referenced in
 * the previous or the desired definition is a parent; the previous names follow table renames.
 * Distinct tables in a cycle give `ForeignKeyCycle`. Each copied table gets a `TableCopy` warning.
 */
const orderClosure = (
  operations: MigrationOperation[],
  renamed: ReadonlyMap<string, string>,
  diagnostics: MigrationDiagnostic[],
  warnings: MigrationWarning[],
) => {
  const rebuilds = operations.filter((operation) => operation._tag === "RebuildTable");
  const keyOf = (operation: RebuildTableOperation) => tableKey(operation.table);
  const temporary = new Map(rebuilds.map((operation) => [keyOf(operation), operation]));
  const parents = new Map(
    rebuilds.map((operation) => {
      const previous = references(operation.before).map((reference) => {
        const target = renamed.get(tableKey(reference));
        return tableKey(
          target === undefined ? reference : { ...reference, name: foldIdentifier(target) },
        );
      });
      const keys = [...references(operation.after).map(tableKey), ...previous];
      return [
        keyOf(operation),
        new Set(keys.filter((key) => key !== keyOf(operation) && temporary.has(key))),
      ] as const;
    }),
  );
  const ordered: RebuildTableOperation[] = [];
  let remaining = rebuilds;
  for (;;) {
    const next = remaining.find(
      (operation) =>
        ![...parents.get(keyOf(operation))!].some((parent) =>
          remaining.some((other) => keyOf(other) === parent),
        ),
    );
    if (!next) {
      break;
    }
    ordered.push(next);
    remaining = remaining.filter((operation) => operation !== next);
  }
  if (remaining.length) {
    // Keep the tables on a cycle: strip those that no remaining table references.
    let cyclic = remaining;
    for (;;) {
      const next = cyclic.filter((operation) =>
        cyclic.some((other) => parents.get(keyOf(other))!.has(keyOf(operation))),
      );
      if (next.length === cyclic.length) {
        break;
      }
      cyclic = next;
    }
    for (const operation of cyclic) {
      diagnostics.push({
        code: "ForeignKeyCycle",
        message:
          'Rebuilding tables that reference each other in a cycle is not supported with referencedRebuild "closure"',
        table: operation.table,
      });
    }
    return;
  }
  let slot = 0;
  operations.forEach((operation, index) => {
    if (operation._tag !== "RebuildTable") {
      return;
    }
    const next = ordered[slot++]!;
    const targets = new Map(
      references(next.after).flatMap((reference) => {
        const parent = temporary.get(tableKey(reference));
        return parent ? [[reference.name, parent.temporaryName] as const] : [];
      }),
    );
    operations[index] = {
      ...next,
      ...(targets.size
        ? {
            references: [...targets].map(([table, temporaryName]) => ({ table, temporaryName })),
          }
        : {}),
    };
    warnings.push({
      code: "TableCopy",
      message: `Rebuilding copies every row of table ${tableKey(next.table)}.`,
      table: next.table,
    });
  });
};

/** The statements of a model by kind, in the order `fromDatabaseSchema` returns them. */
const statementsOf = (statements: readonly SqliteModelObject<string>[]) => ({
  // Option words pass through as strings (see `SqliteLoweringSources`).
  indexes: statements.filter((statement) => statement._tag === "CreateIndex"),
  tables: statements.filter((statement) => statement._tag === "CreateTable") as CreateTable[],
  triggers: statements.filter((statement) => statement._tag === "CreateTrigger"),
  views: statements.filter((statement) => statement._tag === "CreateView"),
  virtualTables: statements.filter((statement) => statement._tag === "CreateVirtualTable"),
});

const lowerMigrationOf = (
  profile: SqliteLoweringProfile,
  model: Sources["model"],
  procedures: DatabaseMigration,
  previous: DatabaseSchema,
  next: DatabaseSchema,
): Effect.Effect<MigrationPlan, SchemaDiffError | EncodeError | MigrationPlanError> =>
  Effect.gen(function* () {
    // ADR 0074: privileges are refused, in the models and in `SetPrivileges` procedures.
    const privileged = privilegeObjects(
      [previous, next],
      procedures.procedures.flatMap((procedure) =>
        procedure._tag === "SetPrivileges" ? [procedure] : [],
      ),
    );
    if (privileged.length) {
      return yield* Effect.fail(
        new EncodeError({ message: "Database model declares privileges unsupported by SQLite" }),
      );
    }
    if (declaresDefaultPrivileges([previous, next], procedures.procedures)) {
      return yield* Effect.fail(
        new EncodeError({
          message: "Database model declares default privileges unsupported by SQLite",
        }),
      );
    }
    const namespaceDiagnostics = procedures.procedures.flatMap(
      (procedure): MigrationDiagnostic[] => {
        if (!("namespace" in procedure) && procedure._tag !== "AlterNamespace") {
          return [];
        }
        const namespace = "namespace" in procedure ? procedure.namespace : procedure.after;
        return [
          {
            code: "UnsupportedNamespace",
            message: `${procedure._tag} is not supported by SQLite`,
            table: { name: namespace.identity.name, schema: namespace.identity.catalog ?? "" },
          },
        ];
      },
    );
    if (namespaceDiagnostics.length) {
      return yield* Effect.fail(new MigrationPlanError({ diagnostics: namespaceDiagnostics }));
    }
    // Types, domains and collations are refused by name, never ignored.
    const typeObjectDiagnostics = procedures.procedures.flatMap(
      (procedure): MigrationDiagnostic[] => {
        const object =
          procedure._tag === "CreateType" || procedure._tag === "DropType"
            ? procedure.type
            : procedure._tag === "CreateDomain" || procedure._tag === "DropDomain"
              ? procedure.domain
              : procedure._tag === "CreateCollation" || procedure._tag === "DropCollation"
                ? procedure.collation
                : procedure._tag === "AlterType" ||
                    procedure._tag === "RenameType" ||
                    procedure._tag === "AlterDomain" ||
                    procedure._tag === "RenameDomain" ||
                    procedure._tag === "AlterCollation" ||
                    procedure._tag === "RenameCollation"
                  ? procedure.after
                  : undefined;
        return object === undefined
          ? []
          : [
              {
                code: "UnsupportedTypeObject",
                message: `${procedure._tag} is not supported by SQLite`,
                table: { name: object.identity.name, schema: object.identity.catalog ?? "" },
              },
            ];
      },
    );
    if (typeObjectDiagnostics.length) {
      return yield* Effect.fail(new MigrationPlanError({ diagnostics: typeObjectDiagnostics }));
    }
    // ADR 0022: sequences are refused by name, never dropped silently.
    const sequenceDiagnostics = procedures.procedures.flatMap(
      (procedure): MigrationDiagnostic[] => {
        if (
          procedure._tag !== "CreateSequence" &&
          procedure._tag !== "DropSequence" &&
          procedure._tag !== "AlterSequence" &&
          procedure._tag !== "RenameSequence"
        ) {
          return [];
        }
        const sequence = "sequence" in procedure ? procedure.sequence : procedure.after;
        const { catalog, name, schema } = sequence.identity;
        return [
          {
            code: "UnsupportedSequence" as const,
            message: `Sequence ${[catalog, schema, name].filter((part) => part !== undefined).join(".")} cannot be written: SQLite has no sequences`,
            table: { name: sequence.identity.name, schema: sequence.identity.catalog ?? "" },
          },
        ];
      },
    );
    // ADR 0023: functions are refused by name, never dropped silently.
    sequenceDiagnostics.push(
      ...procedures.procedures.flatMap((procedure) => {
        if (
          procedure._tag !== "CreateFunction" &&
          procedure._tag !== "DropFunction" &&
          procedure._tag !== "ReplaceFunction"
        ) {
          return [];
        }
        const fn = "function" in procedure ? procedure.function : procedure.after;
        return [
          {
            code: "UnsupportedFunction" as const,
            message: `Function ${functionLabel(fn)} cannot be written: SQLite has no stored functions`,
            table: { name: fn.identity.name, schema: fn.identity.catalog ?? "" },
          },
        ];
      }),
    );
    // ADR 0028: external enums never produce procedures, so the models are checked.
    sequenceDiagnostics.push(
      ...enumObjects(previous, next).map((item) => ({
        code: "UnsupportedEnum" as const,
        message: `${item.label} cannot be written: the SQLite subset has no enum types yet; remove the enum`,
        table: { name: item.identity.name, schema: item.identity.schema ?? "main" },
      })),
    );
    // ADR 0029: comments are refused by name, in the models and in `SetComment` procedures.
    sequenceDiagnostics.push(
      ...commentObjects(
        [previous, next],
        procedures.procedures.flatMap((procedure) =>
          procedure._tag === "SetComment" ? [procedure.target] : [],
        ),
      ).map((item) => ({
        code: "UnsupportedComment" as const,
        message: `${item.label}: comments are not supported in SQLite yet; remove the comment`,
        table: { name: item.identity.name, schema: item.identity.schema ?? "main" },
      })),
    );
    // ADR 0073 Decision 13.6: security labels are refused by their object, in the models and in
    // `SetSecurityLabel` procedures.
    sequenceDiagnostics.push(
      ...securityLabelObjects(
        [previous, next],
        procedures.procedures.flatMap((procedure) =>
          procedure._tag === "SetSecurityLabel" ? [procedure] : [],
        ),
      ).map((item) => ({
        code: "UnsupportedSecurityLabel" as const,
        message: `Security label on ${item.description} cannot be written: the SQLite subset has no security labels yet; remove it`,
        table: { name: item.identity.name, schema: item.identity.schema ?? "main" },
      })),
    );
    sequenceDiagnostics.push(
      ...eventTriggerObjects(previous, next).map((item) => ({
        code: "UnsupportedEventTrigger" as const,
        message: `Event trigger ${item.name} cannot be written: the SQLite subset has no event triggers yet; remove the event trigger`,
        table: { name: item.name, schema: "main" },
      })),
    );
    sequenceDiagnostics.push(
      ...languageObjects(previous, next).map((item) => ({
        code: "UnsupportedLanguage" as const,
        message: `Language ${item.name} cannot be written: the SQLite subset has no procedural languages yet; remove the language`,
        table: { name: item.name, schema: "main" },
      })),
      ...transformObjects(previous, next).map((item) => ({
        code: "UnsupportedTransform" as const,
        message: `Transform for ${JSON.stringify(item.type)} language ${item.language} cannot be written: the SQLite subset has no transforms yet; remove the transform`,
        table: { name: item.language, schema: "main" },
      })),
      ...accessMethodObjects(previous, next).map((item) => ({
        code: "UnsupportedAccessMethod" as const,
        message: `Access method ${item.name} cannot be written: the SQLite subset has no access methods yet; remove the access method`,
        table: { name: item.name, schema: "main" },
      })),
      ...publicationObjects(previous, next).map((item) => ({
        code: "UnsupportedPublication" as const,
        message: `Publication ${item.name} cannot be written: the SQLite subset has no publications yet; remove it`,
        table: { name: item.name, schema: "main" },
      })),
      ...publicationMemberObjects([previous, next], procedureMembers(procedures.procedures)).map(
        (item) => ({
          code: "UnsupportedPublication" as const,
          message: `Member ${publicationMemberLabel(item)} of publication ${item.publication} cannot be written: the SQLite subset has no publications yet; remove it`,
          table: { name: item.table.name, schema: item.table.schema ?? "main" },
        }),
      ),
      ...subscriptionObjects(previous, next).map((item) => ({
        code: "UnsupportedSubscription" as const,
        message: `Subscription ${item.name} cannot be written: the SQLite subset has no subscriptions yet; remove it`,
        table: { name: item.name, schema: "main" },
      })),
      ...conversionObjects(previous, next).map((item) => ({
        code: "UnsupportedConversion" as const,
        message: `Conversion ${item.name} cannot be written: the SQLite subset has no conversions yet; remove the conversion`,
        table: { name: item.name, schema: item.identity.schema ?? "main" },
      })),
      ...operatorObjects(previous, next).map((item) => ({
        code: "UnsupportedOperator" as const,
        message: `Operator ${operatorLabel(item)} cannot be written: the SQLite subset has no operators yet; remove the operator`,
        table: { name: item.identity.name, schema: item.identity.schema ?? "main" },
      })),
      ...castObjects(previous, next).map((item) => ({
        code: "UnsupportedCast" as const,
        message: `Cast from type ${JSON.stringify(item.source)} to type ${JSON.stringify(item.target)} cannot be written: the SQLite subset has no casts yet; remove the cast`,
        table: { name: JSON.stringify(item.source), schema: "main" },
      })),
      ...operatorFamilyObjects(previous, next).map((item) => ({
        code: "UnsupportedOperatorFamily" as const,
        message: `Operator family ${operatorFamilyLabel(item)} cannot be written: the SQLite subset has no operator families yet; remove the operator family`,
        table: { name: item.identity.name, schema: item.identity.schema ?? "main" },
      })),
      ...textSearchObjects(previous, next).map((item) => ({
        code: "UnsupportedTextSearch" as const,
        message: `${textSearchLabel(item).replace("text search", "Text search")} cannot be written: the SQLite subset has no text search objects yet; remove it`,
        table: { name: item.identity.name, schema: item.identity.schema ?? "main" },
      })),
      ...foreignDataObjects(previous, next).map((item) => ({
        code: "UnsupportedForeignData" as const,
        message: `${foreignDataLabel(item)} cannot be written: the SQLite subset has no foreign data yet; remove it`,
        table: { name: item.kind === "userMapping" ? item.server : item.name, schema: "main" },
      })),
    );
    sequenceDiagnostics.push(
      ...ruleObjects(previous, next).map((item) => ({
        code: "UnsupportedRule" as const,
        message: `Rule ${item.name} on ${item.target.name} cannot be written: the SQLite subset has no rules yet; remove the rule`,
        table: { name: item.name, schema: item.identity.schema ?? "main" },
      })),
    );
    sequenceDiagnostics.push(
      ...policyObjects(previous, next).map((item) => ({
        code: "UnsupportedPolicy" as const,
        message: `Policy ${item.name} on ${item.target.name} cannot be written: the SQLite subset has no policies yet; remove the policy`,
        table: { name: item.name, schema: item.identity.schema ?? "main" },
      })),
    );
    sequenceDiagnostics.push(
      ...statisticsObjects(previous, next).map((item) => ({
        code: "UnsupportedStatistics" as const,
        message: `Statistics ${item.name} on ${item.target.name} cannot be written: the SQLite subset has no extended statistics; remove the statistics`,
        table: { name: item.name, schema: item.identity.schema ?? "main" },
      })),
    );
    // ADR 0026: external extensions never produce procedures, so the models are checked.
    sequenceDiagnostics.push(
      ...extensionObjects(previous, next).map((item) => ({
        code: "UnsupportedExtension" as const,
        message: `Extension ${item.name} cannot be written: the SQLite subset has no extensions yet; remove the extension`,
        table: { name: item.name, schema: item.schema ?? "main" },
      })),
    );
    // ADR 0024: externals never produce procedures, so the models are checked.
    sequenceDiagnostics.push(
      ...externalObjects(previous, next).map((item) => ({
        code: "UnsupportedExternal" as const,
        message: `${item.label} cannot be written: the SQLite subset has no external objects yet; remove the external declaration`,
        table: { name: item.identity.name, schema: item.identity.schema ?? "main" },
      })),
    );
    if (sequenceDiagnostics.length) {
      return yield* Effect.fail(new MigrationPlanError({ diagnostics: sequenceDiagnostics }));
    }
    const {
      indexes: beforeIndexes,
      tables: before,
      triggers: beforeTriggers,
      views: beforeViews,
    } = statementsOf(yield* model.fromDatabaseSchema(previous));
    const {
      indexes: afterIndexes,
      tables: after,
      triggers: afterTriggers,
      views: afterViews,
      virtualTables: afterVirtualTables,
    } = statementsOf(yield* model.fromDatabaseSchema(next));
    const virtual = virtualChanges(procedures, afterVirtualTables);
    if (virtual.refusals.length) {
      return yield* Effect.fail(new EncodeError({ message: virtual.refusals.join("; ") }));
    }
    const indexesFor = (indexes: readonly CreateIndex[], table: TableIdentity) =>
      indexes.filter(
        (index) =>
          foldIdentifier(index.schema ?? "main") === table.schema &&
          foldIdentifier(index.table) === table.name,
      );
    const changes = yield* resolveProcedures(procedures, before, after);
    const diagnostics: MigrationDiagnostic[] = [];
    const drops = changes.filter((change) => change._tag === "DropTable");
    const dropped = new Set(drops.map((change) => tableKey(change.table)));
    const renamed = new Map<string, string>();
    for (const change of changes) {
      if (change._tag === "RenameTable") {
        renamed.set(tableKey(tableIdentity(change.before)), change.after.name);
      }
    }
    for (const table of after) {
      for (const reference of references(table)) {
        const key = tableKey(reference);
        const target = renamed.get(key);
        if (target === undefined && !dropped.has(key)) {
          continue;
        }
        diagnostics.push({
          code: "RetainedForeignKey",
          message:
            target === undefined
              ? `The desired schema still references table ${key}, which is scheduled for removal`
              : `The foreign key still references ${JSON.stringify(reference.name)}, which is being renamed to ${JSON.stringify(target)}. Update REFERENCES in the desired schema and refresh the review with --merge-decisions.`,
          table: tableIdentity(table),
        });
      }
    }
    const operations: MigrationOperation[] = [];
    const warnings: MigrationWarning[] = [];
    const reserved = new Set(
      [...before, ...after, ...beforeViews, ...afterViews].map((table) =>
        tableKey(tableIdentity(table)),
      ),
    );
    for (const index of [...beforeIndexes, ...afterIndexes]) {
      reserved.add(
        tableKey({
          name: foldIdentifier(index.name),
          schema: foldIdentifier(index.schema ?? "main"),
        }),
      );
    }
    const reserve = (table: DatabaseVirtualTable) => {
      for (const key of virtualKeys(table)) {
        reserved.add(key);
      }
    };
    [...(previous.virtualTables ?? []), ...(next.virtualTables ?? [])].forEach(reserve);
    const allocate = (schema: string, prefix: string) => {
      let index = 0;
      let name = prefix;
      while (reserved.has(tableKey({ name, schema }))) {
        name = `${prefix}_${++index}`;
      }
      reserved.add(tableKey({ name, schema }));
      return name;
    };
    const answers = new Map(
      procedures.typeChanges?.map((answer) => [
        JSON.stringify([databaseTableKey(answer.table), answer.column]),
        answer,
      ]),
    );
    const conversions = new Map<string, RebuildConversion[]>();
    for (const step of procedures.procedures) {
      if (step._tag !== "AlterTable" && step._tag !== "RenameTable") {
        continue;
      }
      const { catalog, name, schema } = step.after.identity;
      const table = { name, schema: catalog ?? "main" };
      const columns: RebuildConversion[] = [];
      for (const column of pairedColumns(step.before, step.after, step.changes)) {
        const change = {
          after: { column: column.after, schema: next, table: step.after },
          before: { column: column.before, schema: previous, table: step.before },
        };
        const answer = answers.get(
          JSON.stringify([databaseTableKey(step.before.identity), column.before.name]),
        );
        // The author carries a migrated column (ADR 0047): the rebuild converts nothing.
        if (answer?.migrate) {
          continue;
        }
        const reason = unsupportedTypeChange(change);
        if (reason) {
          const { source, target } = typeChange.displayTypes(change);
          diagnostics.push({
            code: "UnsupportedTypeChange",
            column: column.after.name,
            message: `Cannot change column ${JSON.stringify(column.after.name)} from ${source} to ${target}. ${reason}`,
            table,
          });
          continue;
        }
        const classification = typeChange.classify(change);
        if (classification === undefined) {
          continue;
        }
        const { source, target } = typeChange.displayTypes(change);
        if (
          ((classification === "may_fail" || classification === "both") &&
            answer?.failure === undefined) ||
          ((classification === "may_lose" || classification === "both") &&
            answer?.loss === undefined)
        ) {
          diagnostics.push({
            code: "UnresolvedTypeChange",
            column: column.after.name,
            message: `Cannot change column ${JSON.stringify(column.after.name)} from ${source} to ${target} without a type-change decision; resolve migration decisions with dialect.typeChange (ADR 0042).`,
            table,
          });
          continue;
        }
        const conversion = { ...conversionDomain(change), targetColumn: column.after.key };
        const label = [catalog, schema, name, column.after.name]
          .filter((part) => part !== undefined)
          .join(".");
        const guard = (constraint: string) => ({
          constraint,
          scratch: {
            name: allocate(profile.scratchSchema, "__uncutsql_type_change_guard"),
            schema: profile.scratchSchema,
          },
        });
        const failure = answer?.failure;
        columns.push({
          ...conversion,
          ...(failure
            ? {
                failure:
                  "action" in failure
                    ? guard(
                        `type_change_failure: ${label} has values that cannot convert to ${target}`,
                      )
                    : failure.fallback,
              }
            : {}),
          ...(answer?.loss === "guard"
            ? {
                loss: guard(
                  `type_change_loss: ${label} would lose information converting to ${target}`,
                ),
              }
            : {}),
        });
      }
      if (columns.length) {
        conversions.set(tableKey(table), columns);
      }
    }
    // In the fill layout, additive changes run before the fill; `operations` follow it.
    const migrated = migratedOf(procedures);
    const renames: MigrationOperation[] = [];
    const additive: MigrationOperation[] = [];
    const expansions = new Map<string, TableExpansion>();
    // Migrated tables moved out of the way of a new object with their name.
    const stashed = new Map<string, TableIdentity>();
    const renameOrder = orderVirtualRenames(virtual.renames);
    const virtualRenames = renameOrder.sorted.map(({ after, before }): MigrationOperation => ({
      _tag: "RenameTable",
      table: virtualIdentity(before),
      target: after.name,
    }));
    if (migrated) {
      const nameKey = (item: { readonly name: string; readonly schema?: string }) =>
        tableKey({
          name: foldIdentifier(item.name),
          schema: foldIdentifier(item.schema ?? "main"),
        });
      // The names that the new schema takes before contract has dropped their holder.
      const reused = new Set([
        ...afterViews.map(nameKey),
        ...afterIndexes.map(nameKey),
        ...virtual.creations.flatMap((creation) => virtualKeys(creation.model)),
        ...virtual.renames.flatMap(({ after }) => virtualKeys(after)),
      ]);
      const stash = (table: TableIdentity, keys: readonly string[]) => {
        const target = { name: temporaryName(table.name), schema: table.schema };
        const taken = keys.find((key) => reserved.has(key));
        if (taken !== undefined) {
          diagnostics.push({
            code: "TemporaryNameCollision",
            message: `Cannot rename the table out of the way: ${taken} already exists`,
            table,
          });
        }
        stashed.set(tableKey(table), target);
        return target;
      };
      for (const { table } of drops) {
        const key = tableKey(table);
        if (migrated.tables.has(key) && reused.has(key)) {
          stash(table, [tableKey({ name: temporaryName(table.name), schema: table.schema })]);
        }
      }
      const created = new Set(
        changes.flatMap((change) =>
          change._tag === "CreateTable" || change._tag === "RenameTable"
            ? [tableKey(change.table)]
            : [],
        ),
      );
      for (const model of virtual.drops) {
        const table = virtualIdentity(model);
        if (
          !migrated.tables.has(tableKey(table)) ||
          !virtualKeys(model).some((key) => reused.has(key) || created.has(key))
        ) {
          continue;
        }
        if (!virtualTableSupport.renames(model)) {
          diagnostics.push({
            code: "UnsatisfiableOrder",
            message: `Cannot order the changes: the name of virtual table ${tableKey(table)} is reused, and module ${model.module} cannot be renamed out of the way`,
            table,
          });
          continue;
        }
        const replacement = renamedVirtualTable(model, temporaryName(model.name));
        const target = stash(table, virtualKeys(replacement));
        reserve(replacement);
        renames.push({ _tag: "RenameTable", table, target: target.name });
      }
      // Names that a view, an index or a virtual table holds until contract drops it.
      const held = new Map([
        ...beforeViews.map((view) => [nameKey(view), "view"] as const),
        ...beforeIndexes.map((index) => [nameKey(index), "index"] as const),
        ...virtual.drops
          .filter((table) => !stashed.has(tableKey(virtualIdentity(table))))
          .flatMap((table) => virtualKeys(table).map((key) => [key, "virtual table"] as const)),
      ]);
      // A kept virtual table is renamed in expand, before anything else takes or frees a name.
      renames.push(...virtualRenames);
      const busy = new Set([
        ...held.keys(),
        ...drops.flatMap(({ table }) => (stashed.has(tableKey(table)) ? [] : [tableKey(table)])),
        ...changes.flatMap((change) =>
          change._tag === "RenameTable" ? [tableKey(tableIdentity(change.before))] : [],
        ),
      ]);
      for (const { after, before } of virtual.renames) {
        const taken = virtualKeys(after).find((key) => busy.has(key));
        if (taken !== undefined) {
          diagnostics.push({
            code: "UnsatisfiableOrder",
            message: `Cannot order the changes: renaming virtual table ${tableKey(virtualIdentity(before))} comes before the fill, but ${taken} is free only after it`,
            table: virtualIdentity(after),
          });
        }
      }
      for (const change of changes) {
        if (change._tag === "CreateTable" || change._tag === "RenameTable") {
          const kind = held.get(tableKey(change.table));
          if (kind) {
            const verb = change._tag === "CreateTable" ? "creating" : "renaming a table to";
            diagnostics.push({
              code: "UnsatisfiableOrder",
              message: `Cannot order the changes: ${verb} table ${tableKey(change.table)} comes before the fill, but removing ${kind} ${tableKey(change.table)} comes after it`,
              table: change.table,
            });
          }
        }
        if (change._tag === "AlterTable" || change._tag === "RenameTable") {
          const source = tableKey(tableIdentity(change.before));
          const { expansion, problems } = expandTable(change, migrated.columns.get(source));
          expansions.set(tableKey(change.table), expansion);
          diagnostics.push(...problems.map((problem) => ({ ...problem, table: change.table })));
        }
      }
    }
    // Drop children before parents. Cyclic and self-referential drops need a later strategy.
    const pending = [...drops];
    while (pending.length) {
      const index = pending.findIndex(
        (candidate) =>
          !pending.some((other) =>
            references(other.definition).some(
              (reference) => tableKey(reference) === tableKey(candidate.table),
            ),
          ),
      );
      if (index < 0) {
        for (const change of pending) {
          diagnostics.push({
            code: "ForeignKeyCycle",
            message: "Removing cyclic or self-referencing tables is not supported",
            table: change.table,
          });
        }
        break;
      }
      const [change] = pending.splice(index, 1);
      const temporary = stashed.get(tableKey(change!.table));
      if (temporary) {
        renames.push({ _tag: "RenameTable", table: change!.table, target: temporary.name });
      }
      operations.push({ _tag: "DropTable", table: temporary ?? change!.table });
      warnings.push({
        code: "TableDataLoss",
        message: `Dropping table ${tableKey(change!.table)} removes all its data.`,
        table: change!.table,
      });
    }
    for (const change of changes) {
      if (change._tag === "RenameTable") {
        (migrated ? renames : operations).push({
          _tag: "RenameTable",
          table: tableIdentity(change.before),
          target: change.after.name,
        });
      }
    }
    const rebuildNeeded = (
      change: Extract<(typeof changes)[number], { _tag: "AlterTable" | "RenameTable" }>,
    ) =>
      expansions.get(tableKey(change.table))?.rebuild ??
      requiresRebuild(change.changes, change.before.columns, change.after.columns);
    const closure = profile.referencedRebuild === "closure";
    // With "closure", every table that references a rebuilt table, transitively, is rebuilt too.
    // New tables are empty and keep referencing the final names.
    const closureKeys = new Set<string>();
    if (closure) {
      for (const change of changes) {
        if (
          (change._tag === "AlterTable" || change._tag === "RenameTable") &&
          rebuildNeeded(change)
        ) {
          closureKeys.add(tableKey(change.table));
        }
        // A new table that contract rebuilds holds the rows of the fill.
        if (
          migrated &&
          change._tag === "CreateTable" &&
          relaxedTable(change.definition) !== change.definition
        ) {
          closureKeys.add(tableKey(change.table));
        }
      }
      const created = new Set(
        changes.flatMap((change) =>
          change._tag === "CreateTable" ? [tableKey(change.table)] : [],
        ),
      );
      let grown = closureKeys.size > 0;
      while (grown) {
        grown = false;
        for (const table of after) {
          const key = tableKey(tableIdentity(table));
          if (
            !closureKeys.has(key) &&
            !created.has(key) &&
            references(table).some((reference) => closureKeys.has(tableKey(reference)))
          ) {
            closureKeys.add(key);
            grown = true;
          }
        }
      }
    }
    for (const change of changes) {
      if (change._tag === "CreateTable") {
        // Make placement explicit; never conceal baseline drift with IF NOT EXISTS.
        const definition = {
          ...change.definition,
          ifNotExists: false,
          schema: change.table.schema,
          temporary: false,
        };
        if (!migrated) {
          operations.push({ _tag: "CreateTable", definition });
          continue;
        }
        const relaxed = relaxedTable(definition);
        additive.push({ _tag: "CreateTable", definition: relaxed });
        if (relaxed !== definition) {
          operations.push({
            _tag: "RebuildTable",
            after: definition,
            before: relaxed,
            created: true,
            indexesBefore: [],
            table: change.table,
            temporaryName: allocate(change.table.schema, "__uncutsql_rebuild"),
          });
        }
      } else if (change._tag === "AlterTable" || change._tag === "RenameTable") {
        const additions = change.changes.filter((item) => item._tag === "ColumnAdded");
        const expansion = expansions.get(tableKey(change.table));
        if (expansion) {
          for (const { source, target } of expansion.renames) {
            renames.push({ _tag: "RenameColumn", column: source, table: change.table, target });
          }
          for (const column of expansion.additions) {
            additive.push({ _tag: "AddColumn", column, relaxed: true, table: change.table });
          }
        }
        if (rebuildNeeded(change) || closureKeys.has(tableKey(change.table))) {
          // After expand, the copy reads final names.
          const columnRenames = expansion
            ? []
            : change.changes
                .filter((item) => item._tag === "ColumnRenamed")
                .map((item) => ({ source: item.before.name, target: item.after.name }));
          const source = expansion?.expanded ?? change.before;
          const copy = rebuildCopy(source, change.after, columnRenames);
          if (typeof copy === "string") {
            diagnostics.push({ code: "UnsupportedRowCopy", message: copy, table: change.table });
            continue;
          }
          const columnConversions = conversions.get(tableKey(change.table));
          operations.push({
            _tag: "RebuildTable",
            after: change.after,
            before: source,
            ...(expansion ? { source: tableIdentity(change.before) } : {}),
            ...(columnConversions ? { conversions: columnConversions } : {}),
            indexesBefore: indexesFor(beforeIndexes, tableIdentity(change.before)),
            table: change.table,
            temporaryName: allocate(change.table.schema, "__uncutsql_rebuild"),
            ...(columnRenames.length ? { renames: columnRenames } : {}),
          });
          const removed = change.changes.filter((item) => item._tag === "ColumnRemoved");
          if (removed.length) {
            warnings.push({
              code: "ColumnDataLoss",
              message: `Rebuilding ${tableKey(change.table)} removes column data: ${removed.map((item) => JSON.stringify(item.column.name)).join(", ")}.`,
              table: change.table,
            });
          }
        } else if (!expansion) {
          for (const item of additions) {
            operations.push({ _tag: "AddColumn", column: item.column, table: change.table });
          }
        }
      }
    }
    // Closure tables without a change of their own are rebuilt from their current definition.
    const unchanged: TableIdentity[] = [];
    if (closure) {
      const changed = new Set(
        changes.flatMap((change) =>
          change._tag === "AlterTable" || change._tag === "RenameTable"
            ? [tableKey(change.table)]
            : [],
        ),
      );
      for (const table of after) {
        const identity = tableIdentity(table);
        const key = tableKey(identity);
        const previous = before.find((item) => tableKey(tableIdentity(item)) === key);
        if (!closureKeys.has(key) || changed.has(key) || !previous) {
          continue;
        }
        const copy = rebuildCopy(previous, table);
        if (typeof copy === "string") {
          diagnostics.push({ code: "UnsupportedRowCopy", message: copy, table: identity });
          continue;
        }
        unchanged.push(identity);
        operations.push({
          _tag: "RebuildTable",
          after: table,
          before: previous,
          indexesBefore: indexesFor(beforeIndexes, identity),
          table: identity,
          temporaryName: allocate(identity.schema, "__uncutsql_rebuild"),
        });
      }
      orderClosure(operations, renamed, diagnostics, warnings);
    }
    const indexDrops = new Map<string, Extract<MigrationOperation, { _tag: "DropIndex" }>>();
    const indexCreates = new Map<string, Extract<MigrationOperation, { _tag: "CreateIndex" }>>();
    for (const table of unchanged) {
      for (const index of indexesFor(beforeIndexes, table)) {
        const identity = { name: foldIdentifier(index.name), schema: table.schema };
        indexDrops.set(tableKey(identity), { _tag: "DropIndex", index: identity, table });
      }
      for (const index of indexesFor(afterIndexes, table)) {
        indexCreates.set(tableKey({ name: foldIdentifier(index.name), schema: table.schema }), {
          _tag: "CreateIndex",
          definition: { ...index, ifNotExists: false },
          table,
        });
      }
    }
    const rebuilt = new Set(
      operations
        .filter((operation) => operation._tag === "RebuildTable")
        .map((operation) => tableKey(operation.table)),
    );
    for (const procedure of procedures.procedures) {
      if ("trigger" in procedure || procedure._tag === "ReplaceTrigger") {
        continue;
      }
      if (procedure._tag === "ReplaceVirtualTable" || procedure._tag === "RenameVirtualTable") {
        continue;
      }
      if ("view" in procedure || procedure._tag === "ReplaceView") {
        continue;
      }
      if ("namespace" in procedure || procedure._tag === "AlterNamespace") {
        continue;
      }
      if (
        procedure._tag === "SetComment" ||
        procedure._tag === "SetSecurityLabel" ||
        procedure._tag === "SetPrivileges" ||
        procedure._tag === "SetDefaultPrivileges" ||
        "sequence" in procedure ||
        procedure._tag.endsWith("Sequence") ||
        "enum" in procedure ||
        procedure._tag === "RenameEnum" ||
        procedure._tag === "AlterEnum" ||
        "function" in procedure ||
        procedure._tag === "ReplaceFunction" ||
        "type" in procedure ||
        "domain" in procedure ||
        "collation" in procedure ||
        "extension" in procedure ||
        "eventTrigger" in procedure ||
        "virtualTable" in procedure ||
        procedure._tag === "AlterEventTrigger" ||
        "language" in procedure ||
        procedure._tag === "AlterLanguage" ||
        "transform" in procedure ||
        procedure._tag === "AlterTransform" ||
        "accessMethod" in procedure ||
        procedure._tag === "AlterAccessMethod" ||
        "conversion" in procedure ||
        procedure._tag === "AlterConversion" ||
        "operator" in procedure ||
        procedure._tag === "AlterOperator" ||
        "cast" in procedure ||
        procedure._tag === "AlterCast" ||
        "family" in procedure ||
        procedure._tag === "AlterOperatorFamily" ||
        "textSearch" in procedure ||
        procedure._tag === "AlterTextSearchObject" ||
        "foreignData" in procedure ||
        procedure._tag === "AlterForeignData" ||
        "rule" in procedure ||
        procedure._tag === "ReplaceRule" ||
        "policy" in procedure ||
        procedure._tag === "AlterPolicy" ||
        "statistics" in procedure ||
        procedure._tag === "AlterStatistics" ||
        "publication" in procedure ||
        procedure._tag === "AlterPublication" ||
        "member" in procedure ||
        procedure._tag === "AlterPublicationMember" ||
        "subscription" in procedure ||
        procedure._tag === "AlterSubscription" ||
        procedure._tag === "UpdateExtension" ||
        procedure._tag === "MoveExtension"
      ) {
        continue;
      }
      const model = "after" in procedure ? procedure.after : procedure.table;
      const table = { name: model.identity.name, schema: model.identity.catalog! };
      const source = "before" in procedure ? procedure.before.identity : model.identity;
      const old = indexesFor(beforeIndexes, { name: source.name, schema: source.catalog! }),
        desired = indexesFor(afterIndexes, table);
      const drop = (index: CreateIndex) => {
        const identity = { name: foldIdentifier(index.name), schema: table.schema };
        indexDrops.set(tableKey(identity), { _tag: "DropIndex", index: identity, table });
      };
      const create = (index: CreateIndex) =>
        indexCreates.set(tableKey({ name: foldIdentifier(index.name), schema: table.schema }), {
          _tag: "CreateIndex",
          definition: { ...index, ifNotExists: false },
          table,
        });
      if (procedure._tag === "DropTable" || rebuilt.has(tableKey(table))) {
        old.forEach(drop);
      }
      if (procedure._tag === "CreateTable" || rebuilt.has(tableKey(table))) {
        desired.forEach(create);
      }
      if ("changes" in procedure && !rebuilt.has(tableKey(table))) {
        for (const change of procedure.changes) {
          if (change._tag === "IndexRemoved" || change._tag === "IndexChanged") {
            const key = change._tag === "IndexRemoved" ? change.index.key : change.before.key;
            const index = old.find((index) => foldIdentifier(index.name) === key);
            if (!index) {
              return yield* Effect.fail(
                new EncodeError({ message: "Index removal does not match the database context" }),
              );
            }
            drop(index);
          }
          if (change._tag === "IndexAdded" || change._tag === "IndexChanged") {
            const key = change._tag === "IndexAdded" ? change.index.key : change.after.key;
            const index = desired.find((index) => foldIdentifier(index.name) === key);
            if (!index) {
              return yield* Effect.fail(
                new EncodeError({ message: "Index creation does not match the database context" }),
              );
            }
            create(index);
          }
        }
      }
    }
    // SQLite rewrites views and triggers on a rename, and a recreated table is a rebuilt one.
    const affectedSchemas = new Set([
      ...[...renames, ...virtualRenames, ...operations].flatMap((op) =>
        op._tag === "RebuildTable" || op._tag === "RenameTable" || op._tag === "RenameColumn"
          ? [op.table.schema, "temp"]
          : [],
      ),
      ...virtual.recreations.flatMap((table) => [table.schema, "temp"]),
    ]);
    const viewSteps = yield* planViewOperations(
      procedures,
      beforeViews,
      afterViews,
      affectedSchemas,
    );
    const droppedOwners = new Set([
      ...[...viewSteps.drops, ...operations.filter((op) => op._tag === "DropTable")].map((op) =>
        tableKey(op.table),
      ),
      ...stashed.keys(),
    ]);
    const ownerOf = (trigger: CreateTrigger) => ({
      name: foldIdentifier(trigger.target.name),
      schema: trigger.target.schema!,
    });
    const triggerSteps = yield* planDeclarations(
      beforeTriggers,
      afterTriggers,
      procedures.procedures.flatMap((p) => {
        if (p._tag === "ReplaceTrigger") {
          return [{ create: true, drop: true, identity: p.before.identity }];
        }
        if ("trigger" in p) {
          return [
            {
              create: p._tag === "CreateTrigger",
              drop: p._tag === "DropTrigger",
              identity: p.trigger.identity,
            },
          ];
        }
        return [];
      }),
      (trigger) =>
        affectedSchemas.has(tableIdentity(trigger).schema) ||
        droppedOwners.has(tableKey(ownerOf(trigger))),
    );
    const triggerDrops = triggerSteps.drops.map((trigger) => ({
      _tag: "DropTrigger" as const,
      owner: ownerOf(trigger),
      table: tableIdentity(trigger),
    }));
    const triggerCreates = triggerSteps.creates.map((definition) => ({
      _tag: "CreateTrigger" as const,
      definition,
      table: tableIdentity(definition),
    }));
    const guards = (procedures.dropGuards ?? []).map((guard): MigrationOperation => {
      const table = { name: guard.table.name, schema: guard.table.catalog ?? "main" };
      // In a draft the guard runs after the fill, when the table has its final name.
      const target = migrated && renamed.get(tableKey(table));
      const found = previous.virtualTables?.find(
        (item) => tableKey(virtualIdentity(item)) === tableKey(table),
      );
      const record = found && rowCountRecord(found);
      return {
        _tag: "CheckDrop",
        table: target === undefined ? table : { ...table, name: foldIdentifier(target) },
        ...(guard.column !== undefined ? { column: guard.column } : {}),
        ...(record
          ? {
              record: {
                column: record.column,
                id: record.id,
                table: { ...table, name: `${table.name}_${record.suffix}` },
              },
            }
          : {}),
        scratch: {
          name: allocate(profile.scratchSchema, "__uncutsql_drop_guard"),
          schema: profile.scratchSchema,
        },
      };
    });
    // What a table that reads external content depends on may not be touched while it exists.
    const touched = new Map<string, string>();
    for (const op of [...renames, ...operations, ...viewSteps.drops, ...virtualRenames]) {
      if (op._tag === "RebuildTable" && !op.created) {
        touched.set(tableKey(op.table), "rebuild");
        if (op.source) {
          touched.set(tableKey(op.source), "rebuild");
        }
      } else if (op._tag === "RenameTable") {
        touched.set(tableKey(op.table), "rename");
      } else if (op._tag === "DropTable" || op._tag === "DropView") {
        touched.set(tableKey(op.table), "drop");
      }
    }
    for (const table of virtual.drops) {
      touched.set(tableKey(virtualIdentity(table)), "drop");
    }
    for (const { content, reader, source } of keptReaders(previous, virtual.drops)) {
      const renamedColumn = renames.some(
        (op) =>
          op._tag === "RenameColumn" &&
          tableKey(op.table) === source &&
          [...content.columns, content.rowid].includes(foldIdentifier(op.column)),
      );
      const verb = touched.get(source) ?? (renamedColumn ? "rename a column of" : undefined);
      if (verb) {
        const table = virtualIdentity(reader);
        diagnostics.push({
          code: "UnsupportedRowCopy",
          message: `Cannot ${verb} table ${source} while virtual table ${tableKey(table)} reads it as external content and is not recreated`,
          table,
        });
      }
    }
    // Ordinary changes run while a renamed virtual table still holds its old names.
    const stillHeld = new Map(
      virtual.renames.flatMap(({ before }) =>
        virtualKeys(before).map((key) => [key, virtualIdentity(before)] as const),
      ),
    );
    for (const name of migrated
      ? // A draft renames them in expand, before anything is created.
        []
      : [
          ...changes.flatMap((change) =>
            change._tag === "CreateTable" || change._tag === "RenameTable" ? [change.table] : [],
          ),
          ...Array.from(indexCreates.values(), ({ definition, table }) => ({
            name: foldIdentifier(definition.name),
            schema: table.schema,
          })),
        ]) {
      const holder = stillHeld.get(tableKey(name));
      if (holder) {
        diagnostics.push({
          code: "UnsatisfiableOrder",
          message: `Cannot order the changes: ${tableKey(name)} is taken before virtual table ${tableKey(holder)} is renamed`,
          table: name,
        });
      }
    }
    // A copied table is dropped by its copy.
    const copied = new Set(
      virtual.creations.flatMap((creation) => (creation.copy ? [tableKey(creation.table)] : [])),
    );
    const dropsInOrder = orderVirtualDrops(virtual.drops).filter(
      (table) => !copied.has(tableKey(virtualIdentity(table))),
    );
    const virtualDrops = (external: boolean) =>
      dropsInOrder
        .filter((table) => (externalContent(table) !== undefined) === external)
        .map((table): MigrationOperation => {
          const identity = virtualIdentity(table);
          return { _tag: "DropTable", table: stashed.get(tableKey(identity)) ?? identity };
        });
    // Replay refuses to drop a view that an external-content table reads, so those tables go first.
    operations.unshift(
      ...guards,
      ...triggerDrops,
      ...virtualDrops(true),
      ...viewSteps.drops,
      ...indexDrops.values(),
      ...virtualDrops(false),
    );
    warnings.push(...virtual.warnings);
    let views: { contract: typeof viewSteps.creates; expand: typeof viewSteps.creates } = {
      contract: viewSteps.creates,
      expand: [],
    };
    /** The virtual tables that a draft's expand creates. */
    let early: typeof virtual.creations = [];
    if (migrated) {
      const held = new Set(
        [
          ...viewSteps.drops.map((op) => op.table),
          ...Array.from(indexDrops.values(), (op) => op.index),
          ...operations.flatMap((op) => (op._tag === "DropTable" ? [op.table] : [])),
        ].map(tableKey),
      );
      const occupied = new Set([
        ...held,
        ...virtual.drops
          .filter((table) => !stashed.has(tableKey(virtualIdentity(table))))
          .flatMap(virtualKeys),
      ]);
      // A copy and a `'rebuild'` read what contract leaves.
      early = virtual.creations.filter(
        (creation) =>
          !creation.copy &&
          !creation.rebuild &&
          !virtualKeys(creation.model).some((key) => occupied.has(key)),
      );
      const models = next.virtualTables ?? [];
      const planned = new Set(virtual.creations.map((creation) => tableKey(creation.table)));
      for (;;) {
        const chosen = new Set(early.map((creation) => tableKey(creation.table)));
        views = placeViews(viewSteps.creates, {
          held,
          later: new Set([
            ...rebuilt,
            ...indexCreates.keys(),
            ...[...planned].filter((key) => !chosen.has(key)),
          ]),
        });
        // What exists once expand has run and contract does not rebuild.
        const there = new Set([
          ...after
            .map((table) => tableKey(tableIdentity(table)))
            .filter((key) => !rebuilt.has(key)),
          ...[...views.expand, ...viewSteps.retained.map((view) => tableIdentity(view))].map(
            (view) => tableKey("table" in view ? view.table : view),
          ),
          ...models
            .map((table) => tableKey(virtualIdentity(table)))
            .filter((key) => chosen.has(key) || !planned.has(key)),
        ]);
        // External content is read from the source, so the source comes first.
        const found = early.filter((creation) => {
          const source = contentKey(creation.model, models);
          return source === undefined || there.has(source);
        });
        if (found.length === early.length) {
          break;
        }
        early = found;
      }
    }
    const expanded = orderCreations(early, views.expand);
    const creations = orderCreations(
      virtual.creations.filter((creation) => !early.includes(creation)),
      views.contract,
    );
    const lowered = (
      node: VirtualCreation | (typeof viewSteps.creates)[number],
    ): MigrationOperation[] => {
      if (!("model" in node)) {
        return [node];
      }
      const { copy, definition, rebuild, table } = node;
      if (copy) {
        return [
          {
            _tag: "CopyVirtualTable",
            copy,
            definition,
            ...(copy.converted
              ? {
                  scratch: {
                    name: allocate(profile.scratchSchema, "__uncutsql_fit_guard"),
                    schema: profile.scratchSchema,
                  },
                }
              : {}),
            table,
            temporaryName: allocate(table.schema, "__uncutsql_rebuild"),
          },
        ];
      }
      return [
        { _tag: "CreateVirtualTable", definition, table },
        ...(rebuild ? [{ _tag: "RebuildVirtualTable" as const, table }] : []),
      ];
    };
    const expand = [...renames, ...additive, ...expanded.first.flatMap(lowered), ...expanded.rest];
    for (const table of [
      ...renameOrder.cycle.map((rename) => virtualIdentity(rename.before)),
      ...expanded.cycle,
      ...creations.cycle,
    ]) {
      diagnostics.push({
        code: "UnsatisfiableOrder",
        message: `Cannot order the changes: ${tableKey(table)} depends on itself`,
        table,
      });
    }
    operations.push(
      ...indexCreates.values(),
      ...(migrated ? [] : virtualRenames),
      ...creations.first.flatMap(lowered),
      ...creations.rest,
      ...triggerCreates,
    );
    operations.unshift(...expand);
    if (operations.length) {
      for (const view of viewSteps.retained) {
        operations.push({ _tag: "VerifyView", table: tableIdentity(view) });
      }
    }
    if (diagnostics.length) {
      return yield* Effect.fail(new MigrationPlanError({ diagnostics }));
    }
    const guardTable = operations.some(
      (operation) => operation._tag === "RebuildTable" || operation._tag === "DropView",
    )
      ? {
          name: allocate(profile.scratchSchema, "__uncutsql_migration_guard"),
          schema: profile.scratchSchema,
        }
      : undefined;
    const fill = migrated && {
      expand: expand.length,
      subjects: [
        ...migrated.recreated.map((subject) => fillLine(subject, "is re-created empty")),
        ...migrated.subjects.map(({ column, table }) => {
          const key = tableKey(table);
          const target = renamed.get(key);
          const current =
            stashed.get(key) ??
            (target === undefined ? table : { ...table, name: foldIdentifier(target) });
          const temporary =
            column && expansions.get(tableKey(current))?.temporary.get(foldIdentifier(column));
          return fillLine(
            { ...(column === undefined ? {} : { column: temporary ?? column }), table: current },
            "still holds the old values",
          );
        }),
      ],
    };
    return {
      operations,
      warnings,
      ...(guardTable ? { guardTable } : {}),
      ...(fill ? { fill } : {}),
    };
  });

/** Render a plan without executing it. In a transaction envelope, rebuilds disable foreign keys. */
const encodeMigrationOf = (
  profile: SqliteLoweringProfile,
  codecs: ProfileCodecs,
  plan: MigrationPlan,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const { identifier } = codecs;
    const qualified = (table: TableIdentity) => qualifiedTable(table, codecs);
    const abort = profile.abortStatement;
    const enveloped = profile.envelope === "transaction";
    const closure = profile.referencedRebuild === "closure";
    const rebuilds = plan.operations.filter((operation) => operation._tag === "RebuildTable");
    // A closure is written once, at its first rebuild: every replacement is created and filled
    // parents first, the tables are dropped children first, and the replacements renamed
    // parents first.
    const closureSteps = closure
      ? yield* Effect.forEach(rebuilds, (operation) => rebuildSteps(operation, abort, codecs))
      : [];
    const closureScript = [
      ...closureSteps.flatMap((steps) => steps.checks),
      ...closureSteps.flatMap((steps) => steps.copy),
      ...closureSteps.map((steps) => steps.drop).reverse(),
      ...closureSteps.map((steps) => steps.rename),
    ].join("\n");
    const written = yield* Effect.forEach(plan.operations, (operation) =>
      Effect.gen(function* () {
        switch (operation._tag) {
          case "CheckDrop": {
            const table = yield* qualified(operation.table);
            const scratch = yield* qualified(operation.scratch);
            const column =
              operation.column === undefined
                ? undefined
                : yield* identifier.encode(operation.column);
            const source = column === undefined ? table : `${table}.${column}`;
            const { record } = operation;
            const select = record
              ? countRecordSelect(yield* qualified(record.table), record.column, record.id)
              : dropGuardSelect(table, column && source);
            const constraint = yield* identifier.encode(`drop_if_empty: ${source} contains data`);
            return [
              `CREATE TABLE ${scratch} (violation INTEGER CONSTRAINT ${constraint} CHECK (violation = 0));`,
              `${abort} INTO ${scratch} ${select};`,
              `DROP TABLE ${scratch};`,
            ].join("\n");
          }
          case "CreateVirtualTable":
            return yield* codecs.createVirtualTable.encode(operation.definition);
          case "RebuildVirtualTable": {
            const name = yield* identifier.encode(operation.table.name);
            return `INSERT INTO ${yield* qualified(operation.table)} (${name}) VALUES ('rebuild');`;
          }
          case "CopyVirtualTable": {
            const { copy, definition, scratch, temporaryName } = operation;
            const table = yield* qualified(operation.table);
            const replacement = yield* qualified({ ...operation.table, name: temporaryName });
            const written = (columns: VirtualCopy["columns"]) =>
              Effect.forEach(columns, (column) =>
                Effect.all({
                  source: identifier.encode(column.source),
                  target: identifier.encode(column.target),
                }),
              );
            const columns = yield* written(copy.columns);
            const statements = [
              yield* codecs.createVirtualTable.encode({ ...definition, name: temporaryName }),
              `${abort} INTO ${replacement} (${columns.map(({ target }) => target).join(", ")}) SELECT ${columns.map(({ source }) => source).join(", ")} FROM ${table};`,
            ];
            if (copy.converted && scratch) {
              const name = yield* qualified(scratch);
              const [id] = yield* written([copy.converted.id]);
              const constraint = yield* identifier.encode(
                `fit: ${table} holds values that the R*Tree would convert`,
              );
              statements.push(
                `CREATE TABLE ${name} (violations INTEGER CONSTRAINT ${constraint} CHECK (violations = 0));`,
                `${abort} INTO ${name} ${copyGuardSelect(table, replacement, id!, yield* written(copy.converted.columns))};`,
                `DROP TABLE ${name};`,
              );
            }
            statements.push(
              `DROP TABLE ${table};`,
              `ALTER TABLE ${replacement} RENAME TO ${yield* identifier.encode(definition.name)};`,
            );
            return statements.join("\n");
          }
          case "CreateTrigger":
            return yield* codecs.createTrigger.encode(operation.definition);
          case "DropTrigger":
            return `DROP TRIGGER ${yield* qualified(operation.table)};`;
          case "CreateView":
            return yield* codecs.createView.encode(operation.definition);
          case "DropView":
            return `DROP VIEW ${yield* qualified(operation.table)};`;
          case "VerifyView":
            return `${viewCheckSelect(yield* qualified(operation.table))};`;
          case "CreateIndex":
            return yield* codecs.createIndex.encode(operation.definition);
          case "DropIndex":
            return `DROP INDEX ${yield* qualified(operation.index)};`;
          case "RebuildTable":
            if (closure) {
              return operation === rebuilds[0] ? closureScript : "";
            }
            return yield* encodeRebuild(operation, abort, codecs);
          case "CreateTable":
            return yield* codecs.createTable.encode(operation.definition);
          case "RenameTable":
            return `ALTER TABLE ${yield* qualified(operation.table)} RENAME TO ${yield* identifier.encode(operation.target)};`;
          case "RenameColumn":
            return `ALTER TABLE ${yield* qualified(operation.table)} RENAME COLUMN ${yield* identifier.encode(operation.column)} TO ${yield* identifier.encode(operation.target)};`;
          case "DropTable":
            return `DROP TABLE ${yield* qualified(operation.table)};`;
          case "AddColumn": {
            const reason = operation.relaxed ? undefined : unsupportedColumn(operation.column);
            if (reason) {
              return yield* Effect.fail(new EncodeError({ message: reason }));
            }
            return `ALTER TABLE ${yield* qualified(operation.table)} ADD COLUMN ${yield* codecs.columnDefinition.encode(operation.column)};`;
          }
          default:
            return yield* Effect.fail(
              new EncodeError({ message: "Unsupported migration operation" }),
            );
        }
      }),
    );
    const statements = closure ? written.filter((statement) => statement !== "") : written;
    // An empty plan is the empty envelope; operations whose statements were all filtered out are not.
    if (!statements.length && plan.operations.length) {
      return "";
    }
    const warnings = plan.warnings.map(
      (warning) => `-- WARNING: ${warning.message.replace(/[\r\n]/g, " ")}`,
    );
    const { fill } = plan;
    /** The body between the envelope: the preflight, then the statements in their phases. */
    const phased = (preamble: readonly string[]) =>
      fill
        ? [
            "-- Expand",
            ...preamble,
            ...written.slice(0, fill.expand),
            fillPoint,
            ...fill.subjects,
            "-- Contract",
            ...written.slice(fill.expand),
          ].filter((statement) => statement !== "")
        : [...preamble, ...statements];
    const begin =
      fill || plan.operations.some((operation) => operation._tag === "CheckDrop")
        ? "BEGIN IMMEDIATE;"
        : "BEGIN;";
    // Without an envelope, the script is its warning lines and the body.
    const script = (open: readonly string[], body: readonly string[], close: readonly string[]) =>
      (enveloped ? [...warnings, ...open, ...body, ...close] : [...warnings, ...body]).join("\n");
    const droppedViews = plan.operations.filter((op) => op._tag === "DropView");
    if (!rebuilds.length && !droppedViews.length) {
      return script([begin], phased([]), ["COMMIT;"]);
    }
    if (!plan.guardTable) {
      return yield* Effect.fail(
        new EncodeError({ message: "A rebuild plan requires a guard table" }),
      );
    }
    const guard = yield* qualified(plan.guardTable);
    const preflight: string[] = [];
    const triggerDrops = plan.operations.filter((op) => op._tag === "DropTrigger");
    const unknownTrigger = (schema: string, owner: TableIdentity) =>
      Effect.gen(function* () {
        const known = yield* Effect.forEach(
          triggerDrops.filter(
            (op) => op.table.schema === schema && tableKey(op.owner) === tableKey(owner),
          ),
          (op) => sqlString(op.table.name),
        );
        return known.length
          ? `(type = 'trigger' AND name COLLATE NOCASE NOT IN (${known.join(", ")}))`
          : "type = 'trigger'";
      });
    for (const view of droppedViews) {
      const name = yield* sqlString(view.table.name);
      for (const schema of new Set([view.table.schema, "temp"])) {
        const catalog = yield* qualified({ name: "sqlite_schema", schema });
        preflight.push(
          `${abort} INTO ${guard} SELECT count(*) FROM ${catalog} WHERE ${yield* unknownTrigger(schema, view.table)} AND tbl_name = ${name} COLLATE NOCASE;`,
        );
      }
    }
    const unknownViews = (schema: string) =>
      Effect.gen(function* () {
        const known = yield* Effect.forEach(
          droppedViews.filter((view) => view.table.schema === schema),
          (view) => sqlString(view.table.name),
        );
        return known.length
          ? `(type = 'view' AND name COLLATE NOCASE NOT IN (${known.join(", ")}))`
          : "type = 'view'";
      });
    for (const operation of rebuilds) {
      const catalog = yield* qualified({ ...operation.table, name: "sqlite_schema" });
      // The preflight runs before expand renames anything.
      const owner = operation.source ?? operation.table;
      const name = yield* sqlString(operation.source?.name ?? operation.before.name);
      const known = yield* Effect.forEach(operation.indexesBefore ?? [], (index) =>
        sqlString(index.name),
      );
      const unknownIndex = known.length
        ? ` AND name COLLATE NOCASE NOT IN (${known.join(", ")})`
        : "";
      preflight.push(
        `${abort} INTO ${guard} SELECT count(*) FROM ${catalog} WHERE ${yield* unknownViews(operation.table.schema)} OR (tbl_name = ${name} COLLATE NOCASE AND (${yield* unknownTrigger(operation.table.schema, owner)} OR (type = 'index' AND sql IS NOT NULL${unknownIndex})));`,
      );
      if (known.length) {
        preflight.push(
          `${abort} INTO ${guard} SELECT abs(count(*) - ${known.length}) FROM ${catalog} WHERE type = 'index' AND sql IS NOT NULL AND tbl_name = ${name} COLLATE NOCASE AND name COLLATE NOCASE IN (${known.join(", ")});`,
        );
      }
      preflight.push(
        `${abort} INTO ${guard} SELECT count(*) FROM temp.sqlite_schema WHERE ${yield* unknownViews("temp")} OR (${yield* unknownTrigger("temp", owner)} AND tbl_name = ${name} COLLATE NOCASE);`,
      );
    }
    const createGuard = `CREATE TABLE ${guard} (violations INTEGER CHECK (violations = 0));`;
    if (!rebuilds.length) {
      return script(
        [begin],
        [...phased([createGuard, ...preflight]), `DROP TABLE ${guard};`],
        ["COMMIT;"],
      );
    }
    const schemas = new Set(
      plan.operations.map((operation) =>
        operation._tag === "CreateTable"
          ? tableIdentity(operation.definition).schema
          : operation.table.schema,
      ),
    );
    const checks = yield* Effect.forEach([...schemas], (schema) =>
      Effect.map(
        sqlString(schema),
        (name) => `${abort} INTO ${guard} ${foreignKeyCheckSelect(name)};`,
      ),
    );
    const body = [...phased([createGuard, ...preflight]), ...checks, `DROP TABLE ${guard};`];
    if (closure) {
      // Foreign keys stay enabled: the envelope is only the transaction.
      return script([begin], body, ["COMMIT;"]);
    }
    return script(
      [
        "-- Rebuild: run outside a transaction; stop on error, roll back and restore foreign_keys=ON.",
        "PRAGMA foreign_keys=OFF;",
        begin,
      ],
      body,
      ["COMMIT;", "PRAGMA foreign_keys=ON;"],
    );
  });

const defaultLowering = sqliteLowering();

/** Lower caller-supplied logical procedures; comparison and logical planning belong to the caller. */
export const lowerMigration: SqliteLowering["lowerMigration"] = defaultLowering.lowerMigration;

/** Render a plan without executing it. Rebuilds temporarily disable foreign keys. */
export const encodeMigration: SqliteLowering["encodeMigration"] = defaultLowering.encodeMigration;
