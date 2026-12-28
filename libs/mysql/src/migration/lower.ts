import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import {
  accessMethodObjects,
  castObjects,
  commentObjects,
  conversionObjects,
  declaresDefaultPrivileges,
  enumObjects,
  eventTriggerObjects,
  extensionObjects,
  externalObjects,
  foreignDataLabel,
  foreignDataObjects,
  functionLabel,
  languageObjects,
  operatorFamilyLabel,
  operatorFamilyObjects,
  operatorLabel,
  operatorObjects,
  policyObjects,
  privilegeObjects,
  procedureMembers,
  publicationMemberLabel,
  publicationMemberObjects,
  publicationObjects,
  ruleObjects,
  schemaValueEqual,
  securityLabelObjects,
  statisticsObjects,
  subscriptionObjects,
  tableKey,
  textSearchLabel,
  textSearchObjects,
  transformObjects,
  virtualTableObjects,
} from "@uncutsql/core";
import type {
  Constraint,
  DatabaseMigration,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  MigrationProcedure,
  SchemaDiffError,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type {
  CheckElement,
  ColumnDefinition,
  CreateTable,
  ForeignKeyElement,
  TableElement,
} from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { constraintNames } from "../model/constraint-names.ts";
import { indexSyntax } from "../model/constraints.ts";
import {
  checkExternalShape,
  externalReferencePartKey,
  nonAsciiAliasCandidate,
  nonAsciiAliasReason,
} from "../model/externals.ts";
import type { DeclarationEvent, VisibleExternals } from "../model/externals.ts";
import {
  charsetOption,
  collationOption,
  relationIdentity,
  relationLabel,
} from "../model/identity.ts";
import { supportIndexes } from "../model/indexes.ts";
import {
  compareNameParts,
  foldKey,
  isSystemDatabase,
  referencePartKey,
  systemDatabases,
} from "../model/names.ts";
import { namespaceStatement } from "../model/namespaces.ts";
import { optionsPair, tableSyntax } from "../model/tables.ts";
import { queryRelations, viewsInDependencyOrder, viewSyntax } from "../model/views.ts";
import { virtualTablesUnsupported } from "../model/virtual-tables.ts";
import {
  alterActions,
  alterationDiagnostics,
  alterStatement,
  constraintDiff,
  constraintName,
  foreignKeyTarget,
  keysDroppedBy,
  liveConstraints,
  renamesOf,
} from "./alter.ts";
import type { AlteredTable } from "./alter.ts";
import { derivedNameCollisions, longDerivedNames, maxNameLength } from "./names.ts";
import { MigrationPlanError } from "./plan.ts";
import type {
  MigrationDiagnostic,
  MigrationPlan,
  MigrationWarning,
  PlannedStatement,
} from "./plan.ts";
import { mysqlLoweringRules } from "./profile.ts";
import type { LoweringRules } from "./profile.ts";

/*
 * Lowering of ADR 0010 Decisions 1, 2 and 4: drop guards, databases, whole tables, views, table
 * renames, the table alterations of `alter.ts`, and foreign keys dropped in phase 4 and added in
 * phase 9.
 */

/** Names reserved for the history tables and the guards (Decisions 4 and 5). */
const reservedPrefix = "__uncutsql_";

/** The name of the `n`th drop guard of a script (Decision 4). */
const guardName = (n: number): string => `${reservedPrefix}guard_${n}`;

/** `IncompatibleForeignKey` for every foreign key of the `after` model. */
const foreignKeyDiagnostics = (
  rules: LoweringRules,
  model: DatabaseSchema,
): readonly MigrationDiagnostic[] => {
  const tables = new Map(model.tables.map((table) => [tableKey(table.identity), table]));
  // MYF-03 G1 (static control, user decision): an external table is a foreign-key target too,
  // under exactly the precedence the walk's reference resolution uses — a managed relation wins
  // on an exact key, a live managed relation or view case-matching the target keeps the
  // reference on the managed path and blocks the external lookup, and only a qualified target
  // resolves externally, by exact key, the first declaration winning. A folded-only match is a
  // case mismatch, not a resolution, so it produces no type diagnostic on either side. A closed
  // profile reads no external target: it refuses the tables by name instead, and its behavior
  // is unchanged. Ill-typed identities are never folded (MYF-03 G1 review): the registries skip
  // them and the writer refuses them with a typed error.
  const views = new Set<string>();
  for (const view of model.views ?? []) {
    const key = exactIdentityKey(view.identity);
    if (key !== undefined) {
      views.add(key);
    }
  }
  const managedCaseKeys = new Set<string>();
  for (const relation of [...model.tables, ...(model.views ?? [])]) {
    const folded = foldedIdentityKey(relation.identity);
    if (folded !== undefined) {
      managedCaseKeys.add(folded);
    }
  }
  const externals = new Map<string, DatabaseTable>();
  if (rules.model.supportsExternalTables) {
    for (const table of model.externals?.tables ?? []) {
      const key = exactIdentityKey(table.identity);
      if (key !== undefined && !externals.has(key)) {
        externals.set(key, table);
      }
    }
  }
  // Fail-closed non-ASCII (review turn 20, blocker 3): the alias context of the same model, so an
  // unresolved target that may alias an external declaration is refused instead of skipped.
  const aliasContext = externalAliasContext(model);
  return model.tables.flatMap((table) =>
    constraintNames(table, rules.derivedNames).flatMap(({ constraint, kind, name }) => {
      const identity = foreignKeyTarget(constraint);
      const key = tableKey(identity);
      const folded = foldedIdentityKey(identity);
      const managedGuard = folded !== undefined && managedCaseKeys.has(folded);
      const target =
        tables.get(key) ??
        (kind === "ForeignKey" && identity.schema !== undefined && !views.has(key) && !managedGuard
          ? externals.get(key)
          : undefined);
      const columns = constraint.properties["columns"];
      const referenced = constraint.properties["referencedColumns"];
      if (kind !== "ForeignKey" || !Array.isArray(columns) || !Array.isArray(referenced)) {
        return [];
      }
      if (target === undefined) {
        // A target that resolves to no managed or external table exactly, and may alias an
        // external declaration, is refused with the dedicated diagnostic instead of being
        // silently skipped — generate must not emit SQL naming a possible alias (review turn 20,
        // blocker 3). Managed precedence (the exact maps and the guard above) and view precedence
        // are unchanged. A target PROVEN DISTINCT from every declaration — an all-ASCII miss
        // whose proven folds differ — stays deferred to the server, as before; near a non-ASCII
        // declaration a miss is over-refused instead, the documented fail-closed price of
        // claiming no universal fold property (review turn 21, blocker 3).
        if (
          identity.schema === undefined ||
          typeof identity.name !== "string" ||
          typeof identity.schema !== "string" ||
          views.has(key) ||
          managedGuard
        ) {
          return [];
        }
        const alias = nonAsciiAliasCandidate(aliasContext.externals, aliasContext.events, identity);
        if (alias === undefined) {
          return [];
        }
        return [
          {
            code: "UnprovenCaseAlias",
            message: `Foreign key ${name} of ${relationLabel(table.identity)} refers to ${relationLabel(identity)} ${nonAsciiAliasReason(alias, identity)}`,
            table: table.identity,
          },
        ];
      }
      return columns.flatMap((key, index): MigrationDiagnostic[] => {
        const own = table.columns.find((column) => column.key === key);
        const other = target.columns.find((column) => column.key === referenced[index]);
        return own !== undefined &&
          other !== undefined &&
          rules.incompatibleTypes(own.dataType, other.dataType)
          ? [
              {
                code: "IncompatibleForeignKey",
                column: own.key,
                message: `Foreign key ${name} of ${relationLabel(table.identity)} joins column ${own.name} to ${relationLabel(target.identity)}.${other.name}, whose type differs in size, sign, charset or collation; give both columns compatible types`,
                table: table.identity,
              },
            ]
          : [];
      });
    }),
  );
};

const charsetKeys: ReadonlySet<string> = new Set([charsetOption, collationOption]);

/** The option keys of a model value other than the charset keys. */
const unknownOptions = (options: unknown): readonly string[] =>
  isRecord(options) ? Object.keys(options).filter((key) => !charsetKeys.has(key)) : [];

const foreignKeysOf = (table: DatabaseTable): readonly Constraint[] =>
  table.constraints.filter((item) => item.kind === "ForeignKey");

/** The relations a view reads; a malformed query reads nothing and is refused by its encoder. */
const viewReads = (view: DatabaseView): readonly TableIdentity[] => {
  try {
    return queryRelations(view.query as never);
  } catch {
    return [];
  }
};

const databaseOf = (name: string): TableIdentity => ({ name });

/** The diagnostics of a namespace the subset cannot hold. */
const namespaceDiagnostics = (namespace: DatabaseNamespace): readonly MigrationDiagnostic[] => {
  const name = isRecord(namespace) ? String(namespace.name) : "?";
  const reasons = [
    ...(isRecord(namespace.identity) && namespace.identity.catalog !== undefined
      ? ["has a catalog"]
      : []),
    ...unknownOptions(namespace.options).map((key) => `has option ${key}`),
    ...(isSystemDatabase(name) ? [`is a system database (${systemDatabases.join(", ")})`] : []),
  ];
  return reasons.map((reason) => ({
    code: "UnsupportedNamespace",
    message: `Database ${name} ${reason}, which a migration of the subset cannot hold; remove it`,
    table: databaseOf(name),
  }));
};

/** The diagnostics of one procedure that this slice cannot lower. */
const procedureDiagnostics = (procedure: MigrationProcedure): readonly MigrationDiagnostic[] => {
  switch (procedure._tag) {
    case "CreateNamespace":
    case "DropNamespace":
      return namespaceDiagnostics(procedure.namespace);
    case "AlterNamespace": {
      const unsupported = namespaceDiagnostics(procedure.after);
      if (unsupported.length) {
        return unsupported;
      }
      const options = procedure.after.options ?? {};
      return options[charsetOption] === undefined || options[collationOption] === undefined
        ? [
            {
              code: "UnresolvedCharset",
              message: `Database ${procedure.after.name} loses its CHARACTER SET and COLLATE, and the server's default is not known statically; declare CHARACTER SET and COLLATE explicitly`,
              table: databaseOf(procedure.after.name),
            },
          ]
        : [];
    }
    case "CreateSequence":
    case "DropSequence":
    case "AlterSequence":
    case "RenameSequence": {
      const sequence = "sequence" in procedure ? procedure.sequence : procedure.after;
      return [
        {
          code: "UnsupportedSequence",
          message: `Sequence ${relationLabel(sequence.identity)} cannot be written: the subset has no sequences; remove the sequence`,
          table: sequence.identity,
        },
      ];
    }
    case "CreateFunction":
    case "DropFunction":
    case "ReplaceFunction": {
      const fn = "function" in procedure ? procedure.function : procedure.after;
      return [
        {
          code: "UnsupportedFunction",
          message: `Function ${functionLabel(fn)} cannot be written: the MySQL subset has no functions yet; remove the function`,
          table: fn.identity,
        },
      ];
    }
    case "CreateTrigger":
    case "DropTrigger":
    case "ReplaceTrigger": {
      const trigger = "trigger" in procedure ? procedure.trigger : procedure.after;
      return [
        {
          code: "UnsupportedTrigger",
          message: `Trigger ${relationLabel(trigger.identity)} cannot be migrated: triggers are outside the subset; remove the trigger`,
          table: trigger.identity,
        },
      ];
    }
    case "CreateTable":
      return unknownOptions(procedure.table.options).map((key) => ({
        code: "UnsupportedTableOption",
        message: `Table ${relationLabel(procedure.table.identity)} has option ${key}, which the subset's lowering does not support (only ${charsetOption} and ${collationOption}); remove the option`,
        table: procedure.table.identity,
      }));
    default:
      return [];
  }
};

/** The `ReservedName` diagnostics of a model. */
const reservedNames = (
  rules: LoweringRules,
  model: DatabaseSchema,
): readonly MigrationDiagnostic[] => {
  const diagnostics: MigrationDiagnostic[] = [];
  const check = (table: TableIdentity, kind: string, name: string, column?: string) => {
    if (name.startsWith(reservedPrefix)) {
      diagnostics.push({
        code: "ReservedName",
        ...(column === undefined ? {} : { column }),
        message: `${kind} ${name} starts with ${reservedPrefix}, which uncutsql reserves for its history tables and guards; rename the object`,
        table,
      });
    }
  };
  for (const namespace of model.namespaces ?? []) {
    check(databaseOf(namespace.name), "Database", namespace.name);
  }
  for (const table of model.tables) {
    check(table.identity, "Table", table.name);
    for (const column of table.columns) {
      check(table.identity, "Column", column.name, column.key);
    }
    for (const index of table.indexes ?? []) {
      check(table.identity, "Index", index.name);
    }
    for (const item of foreignKeysOf(table)) {
      if (typeof item.properties["index"] === "string") {
        check(table.identity, "Index", item.properties["index"]);
      }
    }
    for (const item of constraintNames(table, rules.derivedNames)) {
      if (!item.derived) {
        check(table.identity, "Constraint", item.name);
      }
    }
  }
  for (const view of model.views ?? []) {
    check(view.identity, "View", view.name);
  }
  return diagnostics;
};

/** `ViewReferencesMissingRelation` and `ViewCycle` over the views of the `after` model. */
const viewDiagnostics = (model: DatabaseSchema): readonly MigrationDiagnostic[] => {
  const diagnostics: MigrationDiagnostic[] = [];
  const views = new Map((model.views ?? []).map((view) => [tableKey(view.identity), view]));
  const relations = new Set([
    ...model.tables.map((table) => tableKey(table.identity)),
    ...views.keys(),
    // MYF-03 G1: a managed view may read an external table, so the external tables are relations
    // too. They create no cycle or ordering edge: the walk below still visits managed views
    // only, and `foreignKeyOrder` never sees them.
    ...(model.externals?.tables ?? []).map((table) => tableKey(table.identity)),
  ]);
  // Fail-closed non-ASCII (review turn 20, blocker 3): the alias context of the same model, and
  // the managed part keys for the precedence the replay walk's guard gives a managed relation.
  const aliasContext = externalAliasContext(model);
  const managedCaseKeys = new Set(
    [...model.tables, ...(model.views ?? [])].flatMap((relation) => {
      const folded = foldedIdentityKey(relation.identity);
      return folded === undefined ? [] : [folded];
    }),
  );
  for (const view of views.values()) {
    for (const target of viewReads(view)) {
      if (relations.has(tableKey(target))) {
        continue;
      }
      const folded = foldedIdentityKey(target);
      const managedPrecedence = folded !== undefined && managedCaseKeys.has(folded);
      // A read that matches no relation exactly and may alias an external declaration is refused
      // with the dedicated diagnostic before the missing-relation one — generate must not emit
      // SQL naming a possible alias. Managed precedence keeps the existing diagnostic, as the
      // replay walk's guard gives it. A read PROVEN DISTINCT from every declaration — an
      // all-ASCII miss — keeps the missing-relation diagnostic too; near a non-ASCII declaration
      // it is over-refused instead, the documented fail-closed price (review turn 21, blocker 3).
      const alias = managedPrecedence
        ? undefined
        : nonAsciiAliasCandidate(aliasContext.externals, aliasContext.events, target);
      if (alias !== undefined) {
        diagnostics.push({
          code: "UnprovenCaseAlias",
          message: `View ${relationLabel(view.identity)} reads ${relationLabel(target)} ${nonAsciiAliasReason(alias, target)}`,
          table: view.identity,
        });
        continue;
      }
      diagnostics.push({
        code: "ViewReferencesMissingRelation",
        message: `View ${relationLabel(view.identity)} reads ${relationLabel(target)}, which the desired schema does not have; update the view query`,
        table: view.identity,
      });
    }
  }
  const state = new Map<string, "done" | "visiting">();
  const visit = (key: string, path: readonly string[]): void => {
    const current = state.get(key);
    if (current === "done") {
      return;
    }
    if (current === "visiting") {
      const cycle = [...path.slice(path.indexOf(key)), key].map((item) =>
        relationLabel(views.get(item)!.identity),
      );
      diagnostics.push({
        code: "ViewCycle",
        message: `Views read each other in a cycle (${cycle.join(" → ")}); break the cycle`,
        table: views.get(key)!.identity,
      });
      return;
    }
    state.set(key, "visiting");
    for (const target of viewReads(views.get(key)!)) {
      const next = tableKey(target);
      if (views.has(next)) {
        visit(next, [...path, key]);
      }
    }
    state.set(key, "done");
  };
  for (const key of views.keys()) {
    visit(key, []);
  }
  return diagnostics;
};

/**
 * Orders tables along their foreign keys: referenced tables first, in model order otherwise. The
 * edges that close a cycle (self-references excepted) are returned apart, as `[table, foreign
 * key]`.
 */
const foreignKeyOrder = (
  tables: readonly DatabaseTable[],
): {
  readonly cyclic: readonly (readonly [DatabaseTable, Constraint])[];
  readonly ordered: readonly DatabaseTable[];
} => {
  const byKey = new Map(tables.map((table) => [tableKey(table.identity), table]));
  const state = new Map<string, "done" | "visiting">();
  const ordered: DatabaseTable[] = [];
  const cyclic: (readonly [DatabaseTable, Constraint])[] = [];
  const visit = (key: string): void => {
    state.set(key, "visiting");
    const table = byKey.get(key)!;
    for (const item of foreignKeysOf(table)) {
      const target = tableKey(foreignKeyTarget(item));
      // MYF-03 G1: an external parent is never in `byKey` — `foreignKeyOrder` reads managed
      // tables only — so it creates no managed ordering edge and no cycle.
      if (target === key || !byKey.has(target)) {
        continue;
      }
      const seen = state.get(target);
      if (seen === "visiting") {
        cyclic.push([table, item]);
      } else if (seen === undefined) {
        visit(target);
      }
    }
    state.set(key, "done");
    ordered.push(table);
  };
  for (const key of byKey.keys()) {
    if (!state.has(key)) {
      visit(key);
    }
  }
  return { cyclic, ordered };
};

/**
 * The `CREATE TABLE` of a new table: every `CHECK` table-level and every `CHECK` and foreign key
 * named explicitly, the supporting indexes as plain keys, and no foreign key of `deferred`, which
 * phase 9 adds. The indexes carry the names, so a foreign key's index name is not written.
 */
const createTableSyntax = (
  rules: LoweringRules,
  table: DatabaseTable,
  declared: ReadonlySet<string>,
  deferred: ReadonlySet<Constraint>,
): Effect.Effect<CreateTable, EncodeError> =>
  Effect.gen(function* () {
    const base = yield* tableSyntax(table, declared, rules.model.charsets, rules.model.indexTypes);
    const label = relationLabel(table.identity);
    const elements = base.elements as readonly TableElement[];
    const names = constraintNames(table, rules.derivedNames);
    const nameOf = new Map(names.map((item) => [item.constraint, item.name]));
    const columns = elements.flatMap((element): ColumnDefinition[] =>
      element._tag === "ColumnDefinition"
        ? [
            {
              ...element,
              attributes: element.attributes.filter((attribute) => attribute._tag !== "Check"),
            },
          ]
        : [],
    );
    const columnChecks = names.flatMap((item): CheckElement[] =>
      item.column === undefined
        ? []
        : [
            {
              _tag: "Check",
              constraint: item.name,
              expression: item.constraint.properties["expression"] as unknown as Expression,
            },
          ],
    );
    // Non-key constraints of the syntax are the table's, in model order.
    const others = table.constraints.filter((item) => item.kind !== "PrimaryKey");
    const otherElements = elements.filter(
      (element) => element._tag === "Check" || element._tag === "ForeignKey",
    );
    const constraints = others.flatMap((item, index): TableElement[] => {
      const element = otherElements[index]!;
      if (element._tag === "ForeignKey") {
        if (deferred.has(item)) {
          return [];
        }
        const { name: _index, ...rest } = element;
        return [{ ...rest, constraint: nameOf.get(item)! }];
      }
      return element._tag === "Check" ? [{ ...element, constraint: nameOf.get(item)! }] : [];
    });
    const support = yield* Effect.forEach(
      supportIndexes(table, rules.model.usableKeyPart),
      (index) => indexSyntax(label, index, rules.model.indexTypes),
    );
    return {
      ...base,
      elements: [
        ...columns,
        ...elements.filter(
          (element) =>
            element._tag === "PrimaryKey" || element._tag === "Unique" || element._tag === "Index",
        ),
        ...support,
        ...columnChecks,
        ...constraints,
      ],
    };
  });

/** A foreign key of a table as a named `ADD FOREIGN KEY` element. */
const foreignKeySyntax = (
  rules: LoweringRules,
  table: DatabaseTable,
  item: Constraint,
  declared: ReadonlySet<string>,
): Effect.Effect<ForeignKeyElement, EncodeError> =>
  Effect.gen(function* () {
    const syntax = yield* createTableSyntax(rules, table, declared, new Set());
    const position = foreignKeysOf(table).indexOf(item);
    const element = syntax.elements.filter((entry) => entry._tag === "ForeignKey")[position]!;
    return element as ForeignKeyElement;
  });

/** A model without namespaces, tables or views as the empty MySQL model; others unchanged. */
const emptyBaseline = (model: DatabaseSchema): DatabaseSchema =>
  model.namespaces === undefined && model.tables.length === 0 && !model.views?.length
    ? { ...model, namespaces: [] }
    : model;

/**
 * The one external shape the collectors read that `checkExternalShape` deliberately leaves to
 * the writer: an external table's identity record. `fromDatabaseSchema` and the canonical form
 * run the writer before `externalObjects`, and the writer is what refuses an identity-less
 * table there; lowering runs the collectors first (MYF-03 G1), so it refuses the shape itself,
 * as an `EncodeError` in the same malformed-externals channel, before any collector reads it
 * and before any plan diagnostic. Content rules stay with the writer and the strict validation;
 * this only makes the collectors total.
 */
const checkExternalTableIdentities = (model: DatabaseSchema): Effect.Effect<void, EncodeError> =>
  Effect.gen(function* () {
    const externals: unknown = model.externals;
    const tables: unknown = isRecord(externals) ? externals["tables"] : undefined;
    if (!Array.isArray(tables)) {
      return; // not an array: the shape gate already refused it
    }
    for (const entry of tables) {
      // The shape gate guarantees a record entry; only the identity is left to the writer.
      const identity: unknown = isRecord(entry) ? entry["identity"] : undefined;
      if (!isRecord(identity) || typeof identity["name"] !== "string") {
        return yield* Effect.fail(
          new EncodeError({
            message:
              "Database model contains malformed externals: an external table has no identity record with a name",
          }),
        );
      }
      // MYF-03 G1 review: every identity field the lowering registries read must be well-typed
      // before any caseKey fold — an object, null or numeric schema or catalog would otherwise
      // throw a TypeError instead of failing in the typed error channel. The writer refuses the
      // same identities with its own typed error; this gate only makes the registries total.
      const schema: unknown = identity["schema"];
      if (schema !== undefined && typeof schema !== "string") {
        return yield* Effect.fail(
          new EncodeError({
            message:
              "Database model contains malformed externals: an external table identity has a schema that is not a string",
          }),
        );
      }
      const catalog: unknown = identity["catalog"];
      if (catalog !== undefined && typeof catalog !== "string") {
        return yield* Effect.fail(
          new EncodeError({
            message:
              "Database model contains malformed externals: an external table identity has a catalog that is not a string",
          }),
        );
      }
    }
  });

/**
 * The fail-closed reference key of an identity, or `undefined` when any field the key reads is
 * ill-typed (fail-closed non-ASCII, review turn 20 blocker 3): each part folds with the proven
 * ASCII fold when pure ASCII and keeps its exact spelling when it carries a non-ASCII character,
 * so the lowering registries and guards read the same relation as the replay walk. The registries
 * skip ill-typed identities rather than folding them — the fold would throw on a non-string — and
 * the writer refuses them with a typed error, so a JSON-restored model or procedure never defects
 * the lowering (MYF-03 G1 review). For ASCII identities the key is byte-identical to the old
 * `caseKey` fold.
 */
const foldedIdentityKey = (identity: unknown): string | undefined => {
  if (!isRecord(identity)) {
    return undefined;
  }
  const name = identity["name"];
  const schema = identity["schema"];
  const catalog = identity["catalog"];
  if (typeof name !== "string") {
    return undefined;
  }
  if (schema !== undefined && typeof schema !== "string") {
    return undefined;
  }
  if (catalog !== undefined && typeof catalog !== "string") {
    return undefined;
  }
  return externalReferencePartKey(identity as unknown as TableIdentity);
};

/** The exact key of an identity, or `undefined` when it is not a record. `tableKey` itself only
 * JSON-stringifies, so it never throws on ill-typed fields. */
const exactIdentityKey = (identity: unknown): string | undefined =>
  isRecord(identity) ? tableKey(identity as unknown as TableIdentity) : undefined;

/** The fail-closed key of a namespace name, or `undefined` when it is not a string. */
const foldedNamespaceKey = (name: unknown): string | undefined =>
  typeof name === "string" ? referencePartKey(name) : undefined;

/**
 * The model-level alias context of `nonAsciiAliasCandidate` (fail-closed non-ASCII, review turn
 * 20 blockers 3 and 6): the model's external tables as visible externals — exact key and
 * fail-closed part key, the first declaration winning, ill-typed identities skipped — and as
 * declaration events, so the lowering and the canonical gate read the same relation as the replay
 * walk. A model without externals yields an empty context, and purely managed references keep
 * their behavior untouched.
 */
const externalAliasContext = (
  model: DatabaseSchema,
): { readonly events: readonly DeclarationEvent[]; readonly externals: VisibleExternals } => {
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
  return { events, externals: { byCaseKey, byKey } };
};

/** The per-model target registries of `externalProcedureDiagnostics`. */
interface TargetRegistries {
  readonly events: readonly DeclarationEvent[];
  readonly externalCaseKeys: ReadonlySet<string>;
  readonly externalKeys: ReadonlySet<string>;
  readonly externals: VisibleExternals;
  readonly externalSchemaCaseKeys: ReadonlySet<string>;
  readonly externalSchemas: ReadonlySet<string>;
  readonly managedCaseKeys: ReadonlySet<string>;
  readonly managedKeys: ReadonlySet<string>;
  readonly managedNamespaceCaseKeys: ReadonlySet<string>;
  readonly managedNamespaces: ReadonlySet<string>;
}

const targetRegistries = (model: DatabaseSchema): TargetRegistries => {
  const externalKeys = new Set<string>();
  const externalCaseKeys = new Set<string>();
  const externalSchemas = new Set<string>();
  const externalSchemaCaseKeys = new Set<string>();
  const managedKeys = new Set<string>();
  const managedCaseKeys = new Set<string>();
  const managedNamespaces = new Set<string>();
  const managedNamespaceCaseKeys = new Set<string>();
  for (const table of model.externals?.tables ?? []) {
    const key = exactIdentityKey(table.identity);
    if (key !== undefined) {
      externalKeys.add(key);
    }
    const folded = foldedIdentityKey(table.identity);
    if (folded !== undefined) {
      externalCaseKeys.add(folded);
    }
    if (isRecord(table.identity) && typeof table.identity["schema"] === "string") {
      externalSchemas.add(table.identity["schema"]);
      externalSchemaCaseKeys.add(referencePartKey(table.identity["schema"]));
    }
  }
  for (const relation of [...model.tables, ...(model.views ?? [])]) {
    const key = exactIdentityKey(relation.identity);
    if (key !== undefined) {
      managedKeys.add(key);
    }
    const folded = foldedIdentityKey(relation.identity);
    if (folded !== undefined) {
      managedCaseKeys.add(folded);
    }
  }
  for (const namespace of model.namespaces ?? []) {
    if (typeof namespace.name === "string") {
      managedNamespaces.add(namespace.name);
      managedNamespaceCaseKeys.add(referencePartKey(namespace.name));
    }
  }
  return {
    ...externalAliasContext(model),
    externalCaseKeys,
    externalKeys,
    externalSchemaCaseKeys,
    externalSchemas,
    managedCaseKeys,
    managedKeys,
    managedNamespaceCaseKeys,
    managedNamespaces,
  };
};

/**
 * MYF-03 G1 review: the diagnostics of caller-supplied procedures and drop guards that target an
 * external table or namespace. Diff-generated procedures never do (ADR 0024: the diff ignores
 * externals), but the public lowering accepts caller-supplied ones, and lowering such a target
 * would either emit SQL naming an external object (DROP TABLE, RENAME TABLE, DROP DATABASE, a
 * guard's ALTER TABLE, a view statement) or silently return an empty plan for the requested
 * operation (CREATE TABLE, ALTER TABLE, CREATE VIEW). Every target-bearing variant is checked —
 * CreateTable and DropTable on their table, AlterTable and RenameTable on both their before and
 * after identities, CreateView, DropView and ReplaceView (view identities share the table name
 * space, so a view procedure can name an external table), CreateNamespace and DropNamespace on
 * their namespace, AlterNamespace on both, and every drop guard.
 *
 * Each endpoint is resolved in the model where its phase operates, with registries built PER
 * MODEL — an opposite-model managed decoy neither suppresses nor causes a refusal:
 * - before endpoints — DropTable, DropView, DropNamespace, the before side of AlterTable,
 *   RenameTable, ReplaceView and AlterNamespace, and every drop guard — resolve against BEFORE;
 * - after endpoints — CreateTable, CreateView, CreateNamespace, and the after side of AlterTable,
 *   RenameTable, ReplaceView and AlterNamespace — resolve against AFTER.
 * Within that endpoint's model only, a managed table, view or namespace wins on an exact key or
 * a folded case-match, and only then does an external exact or folded match refuse the target,
 * so no SQL naming an external object is ever emitted and no requested external operation is
 * silently dropped. Cross-model collisions are not blanket-refused: a managed DropTable whose
 * after model holds an external decoy of the same key, and a managed CreateTable whose before
 * model holds one, remain allowed. Ill-typed identities are never folded: the registries skip
 * them and the writer refuses them with a typed error. A closed profile reads no external
 * target: its by-name refusal of the models is unchanged. SetComment procedures are already
 * refused by name as comments, and function, sequence and trigger procedures by
 * `procedureDiagnostics`.
 */
const externalProcedureDiagnostics = (
  rules: LoweringRules,
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly MigrationDiagnostic[] => {
  if (!rules.model.supportsExternalTables) {
    return [];
  }
  const beforeRegistries = targetRegistries(before);
  const afterRegistries = targetRegistries(after);
  const isExternalTable = (registries: TargetRegistries, identity: unknown): boolean => {
    const key = exactIdentityKey(identity);
    const folded = foldedIdentityKey(identity);
    if (key === undefined) {
      return false;
    }
    if (
      registries.managedKeys.has(key) ||
      (folded !== undefined && registries.managedCaseKeys.has(folded))
    ) {
      return false;
    }
    return (
      registries.externalKeys.has(key) ||
      (folded !== undefined && registries.externalCaseKeys.has(folded))
    );
  };
  const isExternalNamespace = (registries: TargetRegistries, name: unknown): boolean => {
    if (typeof name !== "string") {
      return false;
    }
    const folded = foldedNamespaceKey(name);
    if (
      registries.managedNamespaces.has(name) ||
      (folded !== undefined && registries.managedNamespaceCaseKeys.has(folded))
    ) {
      return false;
    }
    return (
      registries.externalSchemas.has(name) ||
      (folded !== undefined && registries.externalSchemaCaseKeys.has(folded))
    );
  };
  const diagnostics: MigrationDiagnostic[] = [];
  const seen = new Set<string>();
  const table = (registries: TargetRegistries, identity: unknown): void => {
    const key = exactIdentityKey(identity);
    if (key === undefined || seen.has(`table ${key}`)) {
      return;
    }
    if (isExternalTable(registries, identity)) {
      seen.add(`table ${key}`);
      diagnostics.push({
        code: "UnsupportedExternal",
        message: `External table ${relationLabel(identity as unknown as TableIdentity)} cannot be lowered: no procedure targets an external table in the ${rules.model.subsetName} subset; remove the procedure`,
        table: identity as unknown as TableIdentity,
      });
      return;
    }
    // Managed precedence, as the replay walk's guard gives it: a target that matches a managed
    // relation exactly or on the fail-closed part key is a managed procedure, never an alias.
    const folded = foldedIdentityKey(identity);
    if (
      registries.managedKeys.has(key) ||
      (folded !== undefined && registries.managedCaseKeys.has(folded))
    ) {
      return;
    }
    // Fail-closed non-ASCII (review turn 20, blocker 3): a target that matches no registry key
    // but may alias an external declaration — the part key intentionally keeps non-ASCII
    // spellings exact, so the registries alone cannot see the alias — is refused with the
    // dedicated diagnostic. No SQL naming a possible alias is ever emitted, and no requested
    // operation returns an empty success. A target PROVEN DISTINCT from every declaration — an
    // all-ASCII miss — stays allowed, as before; near a non-ASCII declaration a miss is
    // over-refused instead, the documented fail-closed price (review turn 21, blocker 3).
    const alias = nonAsciiAliasCandidate(
      registries.externals,
      registries.events,
      identity as unknown as TableIdentity,
    );
    if (alias !== undefined) {
      seen.add(`table ${key}`);
      diagnostics.push({
        code: "UnprovenCaseAlias",
        message: `Cannot lower ${relationLabel(identity as unknown as TableIdentity)} ${nonAsciiAliasReason(alias, identity as unknown as TableIdentity)}`,
        table: identity as unknown as TableIdentity,
      });
    }
  };
  const namespace = (registries: TargetRegistries, name: unknown): void => {
    if (typeof name !== "string" || seen.has(`database ${name}`)) {
      return;
    }
    if (isExternalNamespace(registries, name)) {
      seen.add(`database ${name}`);
      diagnostics.push({
        code: "UnsupportedExternal",
        message: `External database ${name} cannot be lowered: no procedure targets an external database in the ${rules.model.subsetName} subset; remove the procedure`,
        table: { name },
      });
      return;
    }
    const folded = foldedNamespaceKey(name);
    if (
      registries.managedNamespaces.has(name) ||
      (folded !== undefined && registries.managedNamespaceCaseKeys.has(folded))
    ) {
      return; // managed precedence, as the replay walk's guard gives it
    }
    // Fail-closed non-ASCII (review turn 20, blocker 3): a namespace target that matches no
    // registry key but may alias an external database — compared by the fail-closed name relation
    // in both directions — is refused with the dedicated diagnostic.
    const alias = [...registries.externalSchemas].find(
      (schema) => compareNameParts(schema, name) === "unproven",
    );
    if (alias !== undefined) {
      seen.add(`database ${name}`);
      diagnostics.push({
        code: "UnprovenCaseAlias",
        message: `Cannot lower database ${name}: it may alias the external database ${alias}, whose non-ASCII spelling no Unicode fold can compare, so the possible case alias is refused; write the exact stored spelling`,
        table: { name },
      });
    }
  };
  for (const procedure of migration.procedures) {
    switch (procedure._tag) {
      case "CreateTable":
        table(afterRegistries, procedure.table.identity);
        break;
      case "DropTable":
        table(beforeRegistries, procedure.table.identity);
        break;
      case "AlterTable":
      case "RenameTable":
        table(beforeRegistries, procedure.before.identity);
        table(afterRegistries, procedure.after.identity);
        break;
      case "CreateView":
        table(afterRegistries, procedure.view.identity);
        break;
      case "DropView":
        table(beforeRegistries, procedure.view.identity);
        break;
      case "ReplaceView":
        table(beforeRegistries, procedure.before.identity);
        table(afterRegistries, procedure.after.identity);
        break;
      case "CreateNamespace":
        namespace(afterRegistries, procedure.namespace.name);
        break;
      case "DropNamespace":
        namespace(beforeRegistries, procedure.namespace.name);
        break;
      case "AlterNamespace":
        namespace(beforeRegistries, procedure.before.name);
        namespace(afterRegistries, procedure.after.name);
        break;
      default:
        break;
    }
  }
  for (const guard of migration.dropGuards ?? []) {
    table(beforeRegistries, guard.table);
  }
  return diagnostics;
};

/**
 * Lowers caller-approved logical procedures to a physical plan in the execution order of
 * ADR 0010 Decision 2. Unsupported changes fail with `MigrationPlanError` before any SQL is
 * written; model values the subset cannot write fail as `fromDatabaseSchema` refuses them.
 */
export const lowerMigration = (
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): Effect.Effect<MigrationPlan, EncodeError | MigrationPlanError | SchemaDiffError> =>
  lowerMigrationOf(mysqlLoweringRules, migration, before, after);

/** `lowerMigration` under a lowering profile. */
export const lowerMigrationOf = (
  rules: LoweringRules,
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): Effect.Effect<MigrationPlan, EncodeError | MigrationPlanError | SchemaDiffError> =>
  Effect.gen(function* () {
    // MYF-03 G1: the defensive external shape gate runs on both models before every collector
    // that reads their externals — the enum, comment, extension and external collectors below
    // and the external-table lookup of `viewDiagnostics` — so a malformed JSON-restored model
    // fails as an `EncodeError`, never a defect. It also precedes every plan diagnostic: the
    // precedence is pinned, shape error first.
    yield* checkExternalShape(before);
    yield* checkExternalShape(after);
    yield* checkExternalTableIdentities(before);
    yield* checkExternalTableIdentities(after);
    const fail = (diagnostics: readonly MigrationDiagnostic[]) =>
      Effect.fail(new MigrationPlanError({ diagnostics }));
    // MYF-03 G1 review: caller-supplied procedures and drop guards never target an external
    // table or namespace. The refusal runs after the shape and identity gates and before any
    // other diagnostic or phase construction, so no external SQL is emitted and no requested
    // external operation returns an empty plan.
    const externalProcedures = externalProcedureDiagnostics(rules, migration, before, after);
    if (externalProcedures.length) {
      return yield* fail(externalProcedures);
    }
    const procedures = migration.procedures;
    const virtualTables = virtualTableObjects(before, after);
    if (virtualTables.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: virtualTablesUnsupported(virtualTables, rules.model.subsetName),
        }),
      );
    }
    // ADR 0074: privileges are refused, in the models and in `SetPrivileges` procedures.
    const privileged = privilegeObjects(
      [before, after],
      procedures.flatMap((procedure) => (procedure._tag === "SetPrivileges" ? [procedure] : [])),
    );
    if (privileged.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: `Database model declares privileges unsupported by ${rules.model.subsetName}`,
        }),
      );
    }
    if (declaresDefaultPrivileges([before, after], procedures)) {
      return yield* Effect.fail(
        new EncodeError({
          message: `Database model declares default privileges unsupported by ${rules.model.subsetName}`,
        }),
      );
    }
    const droppedTables = procedures.flatMap((procedure) =>
      procedure._tag === "DropTable" ? [procedure.table] : [],
    );
    const droppedKeys = new Set(droppedTables.map((table) => tableKey(table.identity)));
    const altered = new Map(
      procedures.flatMap((procedure): (readonly [string, AlteredTable])[] =>
        procedure._tag === "AlterTable" || procedure._tag === "RenameTable"
          ? [[tableKey(procedure.after.identity), procedure]]
          : [],
      ),
    );
    const renames = renamesOf([...altered.values()]);

    const early: MigrationDiagnostic[] = [
      ...procedures.flatMap(procedureDiagnostics),
      ...[...altered.values()].flatMap(alterationDiagnostics),
      // ADR 0028: external enums never produce procedures, so the models are checked.
      ...enumObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedEnum",
        message: `${item.label} cannot be written: the ${rules.model.subsetName} subset has no enum types yet; remove the enum`,
        table: item.identity,
      })),
      // ADR 0029: comments are refused by name, in the models and in `SetComment` procedures.
      ...commentObjects(
        [before, after],
        procedures.flatMap((procedure) =>
          procedure._tag === "SetComment" ? [procedure.target] : [],
        ),
      ).map((item): MigrationDiagnostic => ({
        code: "UnsupportedComment",
        message: `${item.label}: comments are not supported in ${rules.model.subsetName} yet; remove the comment`,
        table: item.identity,
      })),
      // ADR 0073 Decision 13.6: security labels are refused by their object, in the models and in
      // `SetSecurityLabel` procedures.
      ...securityLabelObjects(
        [before, after],
        procedures.flatMap((procedure) =>
          procedure._tag === "SetSecurityLabel" ? [procedure] : [],
        ),
      ).map((item): MigrationDiagnostic => ({
        code: "UnsupportedSecurityLabel",
        message: `Security label on ${item.description} cannot be written: the ${rules.model.subsetName} subset has no security labels yet; remove it`,
        table: item.identity,
      })),
      ...eventTriggerObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedEventTrigger",
        message: `Event trigger ${item.name} cannot be written: the ${rules.model.subsetName} subset has no event triggers yet; remove the event trigger`,
        table: { name: item.name },
      })),
      ...languageObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedLanguage",
        message: `Language ${item.name} cannot be written: the ${rules.model.subsetName} subset has no procedural languages yet; remove the language`,
        table: { name: item.name },
      })),
      ...transformObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedTransform",
        message: `Transform for ${JSON.stringify(item.type)} language ${item.language} cannot be written: the ${rules.model.subsetName} subset has no transforms yet; remove the transform`,
        table: { name: item.language },
      })),
      ...accessMethodObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedAccessMethod",
        message: `Access method ${item.name} cannot be written: the ${rules.model.subsetName} subset has no access methods yet; remove the access method`,
        table: { name: item.name },
      })),
      ...publicationObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedPublication",
        message: `Publication ${item.name} cannot be written: the ${rules.model.subsetName} subset has no publications yet; remove it`,
        table: { name: item.name },
      })),
      ...publicationMemberObjects([before, after], procedureMembers(procedures)).map(
        (item): MigrationDiagnostic => ({
          code: "UnsupportedPublication",
          message: `Member ${publicationMemberLabel(item)} of publication ${item.publication} cannot be written: the ${rules.model.subsetName} subset has no publications yet; remove it`,
          table: item.table,
        }),
      ),
      ...subscriptionObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedSubscription",
        message: `Subscription ${item.name} cannot be written: the ${rules.model.subsetName} subset has no subscriptions yet; remove it`,
        table: { name: item.name },
      })),
      ...conversionObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedConversion",
        message: `Conversion ${item.name} cannot be written: the ${rules.model.subsetName} subset has no conversions yet; remove the conversion`,
        table: { name: item.name },
      })),
      ...operatorObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedOperator",
        message: `Operator ${operatorLabel(item)} cannot be written: the ${rules.model.subsetName} subset has no operators yet; remove the operator`,
        table: item.identity,
      })),
      ...castObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedCast",
        message: `Cast from type ${JSON.stringify(item.source)} to type ${JSON.stringify(item.target)} cannot be written: the ${rules.model.subsetName} subset has no casts yet; remove the cast`,
        table: { name: JSON.stringify(item.source) },
      })),
      ...operatorFamilyObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedOperatorFamily",
        message: `Operator family ${operatorFamilyLabel(item)} cannot be written: the ${rules.model.subsetName} subset has no operator families yet; remove the operator family`,
        table: item.identity,
      })),
      ...textSearchObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedTextSearch",
        message: `${textSearchLabel(item).replace("text search", "Text search")} cannot be written: the ${rules.model.subsetName} subset has no text search objects yet; remove it`,
        table: item.identity,
      })),
      ...foreignDataObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedForeignData",
        message: `${foreignDataLabel(item)} cannot be written: the ${rules.model.subsetName} subset has no foreign data yet; remove it`,
        table: { name: item.kind === "userMapping" ? item.server : item.name },
      })),
      ...ruleObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedRule",
        message: `Rule ${item.name} on ${item.target.name} cannot be written: the ${rules.model.subsetName} subset has no rules yet; remove the rule`,
        table: item.identity,
      })),
      ...policyObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedPolicy",
        message: `Policy ${item.name} on ${item.target.name} cannot be written: the ${rules.model.subsetName} subset has no policies yet; remove the policy`,
        table: item.identity,
      })),
      ...statisticsObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedStatistics",
        message: `Statistics ${item.name} on ${item.target.name} cannot be written: the ${rules.model.subsetName} subset has no extended statistics; remove the statistics`,
        table: item.identity,
      })),
      // ADR 0026: external extensions never produce procedures, so the models are checked.
      ...extensionObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedExtension",
        message: `Extension ${item.name} cannot be written: the ${rules.model.subsetName} subset has no extensions yet; remove the extension`,
        table:
          item.schema === undefined
            ? { name: item.name }
            : { name: item.name, schema: item.schema },
      })),
      // ADR 0024: externals never produce procedures, so the models are checked. MYF-03 G1: the
      // refusal is gated by profile and kind, and the two refusals stay distinct — an external
      // function is refused by name under every profile (the schema objects roadmap brings
      // functions), an external table under a closed profile is refused by name, and an external
      // table under an open profile proceeds to the strict `rules.fromDatabaseSchema` validation
      // below, which refuses what the subset cannot write. No external is ever lowered.
      ...externalObjects(before, after).flatMap((item): MigrationDiagnostic[] => {
        if (item.function !== undefined) {
          return [
            {
              code: "UnsupportedExternal",
              message: `${item.label} cannot be written: the ${rules.model.subsetName} subset has no external functions yet; remove the external declaration`,
              table: item.identity,
            },
          ];
        }
        return rules.model.supportsExternalTables
          ? []
          : [
              {
                code: "UnsupportedExternal",
                message: `${item.label} cannot be written: the ${rules.model.subsetName} subset has no external objects yet; remove the external declaration`,
                table: item.identity,
              },
            ];
      }),
      ...reservedNames(rules, after),
      ...foreignKeyDiagnostics(rules, after),
    ];
    // A surviving foreign key cannot reference a dropped table.
    for (const table of after.tables) {
      for (const item of foreignKeysOf(table)) {
        const target = foreignKeyTarget(item);
        if (droppedKeys.has(tableKey(target))) {
          early.push({
            code: "RetainedForeignKey",
            message: `A foreign key of ${relationLabel(table.identity)} still references ${relationLabel(target)}, which is dropped; update REFERENCES in the desired schema, then refresh decisions with --merge-decisions`,
            table: table.identity,
          });
        }
      }
    }
    early.push(...viewDiagnostics(after));
    if (early.length) {
      return yield* fail(early);
    }
    // Lowering refuses exactly what materialization refuses. Core's default baseline
    // `{ tables: [] }` is the empty database (ADR 0010 Decision 6). MYF-03 G1: under an open
    // profile these calls also validate the externals strictly, through `fromDatabaseSchema`'s
    // shared gateway. Their returned statements — `DECLARE EXTERNAL` included — are validation
    // only and are never appended: DECLARE EXTERNAL stays outside the migration statement
    // allowlist (ADR 0065 Decision 10.4), and no external CREATE, ALTER, DROP or RENAME is
    // lowered. The plan holds managed procedures and qualified references only.
    yield* rules.fromDatabaseSchema(emptyBaseline(before));
    yield* rules.fromDatabaseSchema(emptyBaseline(after));
    const nameScope = rules.model.constraintNameScope;
    const derived: MigrationDiagnostic[] = [
      ...longDerivedNames(after, rules.derivedNames).map((issue): MigrationDiagnostic => ({
        code: "DerivedNameTooLong",
        message: `The derived ${issue.kind === "Check" ? "CHECK" : "foreign-key"} name ${issue.name} of ${relationLabel(issue.table)} exceeds ${maxNameLength} characters; name the constraint with CONSTRAINT name`,
        table: issue.table,
      })),
      ...derivedNameCollisions(after, rules.derivedNames, nameScope).map(
        (issue): MigrationDiagnostic => ({
          code: "DerivedNameCollision",
          message: `The derived ${issue.kind === "Check" ? "CHECK" : "foreign-key"} name ${issue.name} of ${relationLabel(issue.table)} is another constraint's name in ${nameScope.within}; name the constraint with CONSTRAINT name`,
          table: issue.table,
        }),
      ),
    ];
    if (derived.length) {
      return yield* fail(derived);
    }

    const declared = new Set((after.namespaces ?? []).map((namespace) => namespace.name));
    const statements: PlannedStatement[] = [];
    const warnings: MigrationWarning[] = [];

    // Phase 1: drop guards, numbered per script. The check fails on a row or a non-NULL value
    // and keeps data out until the drop, which removes it.
    for (const [index, guard] of (migration.dropGuards ?? []).entries()) {
      statements.push({
        _tag: "Guard",
        ...(guard.column === undefined ? {} : { column: guard.column }),
        name: guardName(index + 1),
        table: guard.table,
      });
    }

    // Phase 2: create and alter databases.
    for (const procedure of procedures) {
      if (procedure._tag === "CreateNamespace") {
        statements.push({
          _tag: "CreateDatabase",
          definition: yield* namespaceStatement(procedure.namespace, rules.model.charsets),
        });
      } else if (procedure._tag === "AlterNamespace") {
        const pair = yield* optionsPair(
          `Database ${procedure.after.name}`,
          procedure.after.options,
          rules.model.charsets,
        );
        statements.push({ _tag: "AlterDatabase", name: procedure.after.name, ...pair! });
      }
    }

    // Phase 3: affected views, dependents first, in one statement.
    const beforeViews = new Map(
      (before.views ?? []).map((view) => [tableKey(view.identity), view]),
    );
    const afterViews = new Map((after.views ?? []).map((view) => [tableKey(view.identity), view]));
    const affected = new Set<string>();
    for (const procedure of procedures) {
      if (procedure._tag === "DropView") {
        affected.add(tableKey(procedure.view.identity));
      } else if (procedure._tag === "ReplaceView") {
        affected.add(tableKey(procedure.before.identity));
      }
    }
    // Relations whose readers are affected: dropped, renamed, or with any column added, removed,
    // renamed or changed, since a view's definition is frozen at creation.
    const changedKeys = new Set(droppedKeys);
    for (const table of altered.values()) {
      if (
        table.before.name !== table.after.name ||
        table.changes.some((change) =>
          ["ColumnAdded", "ColumnChanged", "ColumnRemoved", "ColumnRenamed"].includes(change._tag),
        )
      ) {
        changedKeys.add(tableKey(table.before.identity));
      }
    }
    const readers = new Map<string, string[]>();
    for (const [key, view] of beforeViews) {
      for (const target of viewReads(view)) {
        const targetKey = tableKey(target);
        readers.set(targetKey, [...(readers.get(targetKey) ?? []), key]);
        if (changedKeys.has(targetKey)) {
          affected.add(key);
        }
      }
    }
    // A Set visits the members added while iterating it.
    for (const key of affected) {
      const pending = [key];
      while (pending.length) {
        for (const reader of readers.get(pending.pop()!) ?? []) {
          if (!affected.has(reader)) {
            affected.add(reader);
            pending.push(reader);
          }
        }
      }
    }
    const viewDrops: TableIdentity[] = [];
    {
      const done = new Set<string>();
      const visit = (key: string): void => {
        if (done.has(key)) {
          return;
        }
        done.add(key);
        for (const reader of readers.get(key) ?? []) {
          visit(reader);
        }
        viewDrops.push(beforeViews.get(key)!.identity);
      };
      for (const key of beforeViews.keys()) {
        if (affected.has(key)) {
          visit(key);
        }
      }
    }
    if (viewDrops.length) {
      statements.push({ _tag: "DropViews", views: viewDrops });
    }

    // Phase 4: foreign keys dropped, one statement per table in `before` order, under their
    // `before` names. Those of surviving tables that phase 9 adds back are kept by `after` key
    // and folded `after` name.
    const foreignKeyDrops = new Map<string, string[]>();
    const foreignKeyAdds = new Map<string, Set<string>>();
    const dropForeignKey = (table: TableIdentity, name: string) => {
      const key = tableKey(table);
      foreignKeyDrops.set(key, [...(foreignKeyDrops.get(key) ?? []), name]);
    };
    const addForeignKey = (table: TableIdentity, name: string) => {
      const key = tableKey(table);
      foreignKeyAdds.set(key, new Set([...(foreignKeyAdds.get(key) ?? []), foldKey(name)]));
    };
    // Changed foreign keys: removed, changed or recreated ones (the physical diff), and equal
    // ones that use a retyped column on either side or reference a key phase 7 drops.
    const byBefore = new Map(
      [...altered.values()].map((table) => [tableKey(table.before.identity), table]),
    );
    const afterTables = new Map(after.tables.map((table) => [tableKey(table.identity), table]));
    const retyped = new Map<string, Set<string>>();
    const keysDropped = new Map<string, readonly (readonly string[])[]>();
    for (const [key, table] of altered) {
      retyped.set(
        key,
        new Set(
          table.changes.flatMap((change) =>
            (change._tag === "ColumnChanged" || change._tag === "ColumnRenamed") &&
            !schemaValueEqual(change.before.dataType, change.after.dataType)
              ? [change.after.key]
              : [],
          ),
        ),
      );
      keysDropped.set(key, keysDroppedBy(rules, table, renames));
    }
    for (const table of before.tables) {
      const beforeKey = tableKey(table.identity);
      if (droppedKeys.has(beforeKey)) {
        continue;
      }
      const alteration = byBefore.get(beforeKey);
      const target = alteration?.after ?? afterTables.get(beforeKey);
      if (target === undefined) {
        continue;
      }
      const afterKey = tableKey(target.identity);
      const diff =
        alteration === undefined ? undefined : constraintDiff(rules, alteration, renames);
      const changed = new Set<string>();
      for (const entry of diff?.drops ?? []) {
        if (entry.constraint.kind === "ForeignKey") {
          changed.add(foldKey(entry.name));
          dropForeignKey(table.identity, entry.original);
        }
      }
      for (const item of diff?.adds ?? []) {
        if (item.kind === "ForeignKey") {
          addForeignKey(target.identity, constraintName(item));
        }
      }
      for (const entry of liveConstraints(rules, table, target, renames)) {
        const item = entry.constraint;
        if (item.kind !== "ForeignKey" || changed.has(foldKey(entry.name))) {
          continue;
        }
        const columns = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
        const referencedKey = tableKey(foreignKeyTarget(item));
        const own = columns(item.properties["columns"]);
        const referenced = columns(item.properties["referencedColumns"]);
        const usesRetyped =
          own.some((column) => retyped.get(afterKey)?.has(column)) ||
          referenced.some((column) => retyped.get(referencedKey)?.has(column));
        const losesKey = (keysDropped.get(referencedKey) ?? []).some(
          (key) =>
            key.length >= referenced.length &&
            referenced.every((column, index) => key[index] === column),
        );
        if (usesRetyped || losesKey) {
          dropForeignKey(table.identity, entry.original);
          addForeignKey(target.identity, entry.name);
        }
      }
    }
    // Foreign keys that connect dropped tables in a cycle.
    const drops = foreignKeyOrder(droppedTables);
    for (const [table, item] of drops.cyclic) {
      dropForeignKey(
        table.identity,
        constraintNames(table, rules.derivedNames).find((entry) => entry.constraint === item)!.name,
      );
    }
    for (const table of before.tables) {
      const names = foreignKeyDrops.get(tableKey(table.identity));
      if (names !== undefined) {
        statements.push({
          _tag: "AlterTable",
          actions: names.map((name) => ({ _tag: "DropForeignKey", name })),
          table: table.identity,
        });
      }
    }

    // Phase 5: drop tables, children first, in one statement or one per table (the profile's
    // `dropTables` form).
    if (droppedTables.length) {
      const tables = drops.ordered.toReversed().map((table) => table.identity);
      if (rules.dropTables === "perTable") {
        statements.push(
          ...tables.map((table): PlannedStatement => ({ _tag: "DropTables", tables: [table] })),
        );
      } else {
        statements.push({ _tag: "DropTables", tables });
      }
      for (const table of tables) {
        warnings.push({
          code: "TableDataLoss",
          message: `Dropping table ${relationLabel(table)} removes all its data.`,
          table,
        });
      }
    }

    // Phase 6: rename tables, in one statement. A rename never moves a table between databases.
    const renamed = [...altered.values()].filter((table) => table.before.name !== table.after.name);
    if (renamed.length) {
      statements.push({
        _tag: "RenameTables",
        pairs: renamed.map((table) => [table.before.identity, table.after.name] as const),
      });
    }

    // Phase 7: alter surviving tables, one statement each, in model order. The supporting
    // indexes of the foreign keys phase 9 adds back are rebuilt explicitly, so the server keeps
    // their names (an index it generated would take the constraint's name).
    const beforeTables = new Map(before.tables.map((table) => [tableKey(table.identity), table]));
    for (const table of after.tables) {
      const key = tableKey(table.identity);
      const added = foreignKeyAdds.get(key) ?? new Set<string>();
      const keyColumns = constraintNames(table, rules.derivedNames).flatMap(
        ({ constraint, kind, name }) =>
          kind === "ForeignKey" &&
          added.has(foldKey(name)) &&
          Array.isArray(constraint.properties["columns"])
            ? [constraint.properties["columns"].map(String)]
            : [],
      );
      const rebuilt = new Set(
        supportIndexes(table, rules.model.usableKeyPart)
          .filter((index) => {
            const columns = index.terms.map((term) =>
              isRecord(term) ? String(term["column"]) : "",
            );
            return keyColumns.some((own) => own.every((column, at) => columns[at] === column));
          })
          .map((index) => foldKey(index.name)),
      );
      const source = beforeTables.get(key);
      const alteration =
        altered.get(key) ??
        (rebuilt.size && source !== undefined
          ? { after: table, before: source, changes: [] }
          : undefined);
      if (alteration !== undefined) {
        const result = yield* alterActions(rules, alteration, renames, rebuilt);
        const statement = alterStatement(table.identity, result.actions);
        if (statement !== undefined) {
          statements.push(statement);
        }
        warnings.push(...result.warnings);
      }
    }

    // Phase 8: create tables, referenced tables first. Foreign keys to tables that exist by
    // then are inline; those that close a cycle among new tables wait for phase 9.
    const createdKeys = new Set(
      procedures.flatMap((procedure) =>
        procedure._tag === "CreateTable" ? [tableKey(procedure.table.identity)] : [],
      ),
    );
    const creates = foreignKeyOrder(
      after.tables.filter((table) => createdKeys.has(tableKey(table.identity))),
    );
    const deferred = new Set(creates.cyclic.map(([, item]) => item));
    for (const table of creates.ordered) {
      statements.push({
        _tag: "CreateTable",
        definition: yield* createTableSyntax(rules, table, declared, deferred),
      });
    }

    // Phase 9: foreign keys added, one statement per table: the deferred ones of new tables in
    // creation order, then those of surviving tables in model order.
    const surviving = after.tables.filter((table) => !createdKeys.has(tableKey(table.identity)));
    for (const table of [...creates.ordered, ...surviving]) {
      const added = foreignKeyAdds.get(tableKey(table.identity)) ?? new Set<string>();
      const names = new Map(
        constraintNames(table, rules.derivedNames).map((item) => [item.constraint, item.name]),
      );
      const items = foreignKeysOf(table).filter(
        (item) => deferred.has(item) || added.has(foldKey(names.get(item)!)),
      );
      if (items.length) {
        statements.push({
          _tag: "AlterTable",
          actions: yield* Effect.forEach(items, (item) =>
            Effect.map(foreignKeySyntax(rules, table, item, declared), (element) => ({
              _tag: "AddForeignKey" as const,
              element,
            })),
          ),
          table: table.identity,
        });
      }
    }

    // Phase 10: create views, dependencies first: new, replaced, and dropped in phase 3 but
    // still desired.
    const viewCreates = new Set([...affected].filter((key) => afterViews.has(key)));
    for (const procedure of procedures) {
      if (procedure._tag === "CreateView") {
        viewCreates.add(tableKey(procedure.view.identity));
      } else if (procedure._tag === "ReplaceView") {
        viewCreates.add(tableKey(procedure.after.identity));
      }
    }
    const views = yield* viewsInDependencyOrder(
      yield* Effect.forEach([...afterViews.values()], (view) => viewSyntax(view, declared)),
    );
    for (const definition of views) {
      if (viewCreates.has(tableKey(relationIdentity(definition.database, definition.name)))) {
        statements.push({ _tag: "CreateView", definition });
      }
    }

    // Phase 11: drop databases after every object they contained.
    for (const procedure of procedures) {
      if (procedure._tag === "DropNamespace") {
        statements.push({ _tag: "DropDatabase", name: procedure.namespace.name });
      }
    }
    return { statements, warnings };
  });
