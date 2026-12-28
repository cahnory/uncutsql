// What a structural statement costs (ADR 0049 Decision 7): the table locks of mode SHARE and
// stronger it takes, and the rewrites, validation scans and index builds it runs.
import { tableKey } from "@uncutsql/core";
import type {
  CostItem,
  DatabaseColumn,
  DatabaseTable,
  StructureStep,
  TableIdentity,
} from "@uncutsql/core";
import { taggedNodes } from "@uncutsql/core/utils";

import type { AlterTable, AlterTableStatementAction } from "../codecs/alter-table.ts";
import type { Statement } from "../codecs/schema.ts";
import type { TableLockMode } from "../codecs/session-data.ts";
import { binaryCoercible } from "../migration/casts.ts";
import { derivedIndexName, namedConstraints } from "../migration/names.ts";
import { indexTablespaceOf, movedIndexes } from "./alter-index.ts";
import { indexEntryIdentity } from "./alter-index.ts";
import { applicationOrder, reachedTables } from "./alter-order.ts";
import { typeContains } from "./alter-types.ts";
import {
  columnForeignKeys,
  constraintForeignKeys,
  foreignKeysNeeding,
  skippedAction,
} from "./alterations.ts";
import { foreignKeyReferences } from "./constraints.ts";
import { constant } from "./data-flow-values.ts";
import type { DataType } from "./data-type.ts";
import { domainChecks, notNullOf } from "./domains.ts";
import { isForeignTable } from "./foreign-tables.ts";
import { callableFunctions } from "./functions.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import { clustered, reindexed } from "./index-maintenance.ts";
import { treeDescendantKeys } from "./inheritance.ts";
import { isPartitioned } from "./partitioning.ts";
import { partitionKeys, partitionLinkOf } from "./partitions.ts";
import { parametersLockExclusively } from "./storage-parameters.ts";
import { accessMethodOf, movedByAll, tablespaceOf, unloggedOption } from "./table-options.ts";
import { temporaryOf, temporarySchema } from "./temporary-tables.ts";
import type { Temporaries } from "./temporary-tables.ts";
import type { TypeStructure } from "./type-changes.ts";
import { isMaterialized } from "./views.ts";

type LockMode = "ACCESS EXCLUSIVE" | "EXCLUSIVE" | "SHARE" | "SHARE ROW EXCLUSIVE";

const strength: Readonly<Record<LockMode, number>> = {
  "ACCESS EXCLUSIVE": 3,
  EXCLUSIVE: 2,
  SHARE: 0,
  "SHARE ROW EXCLUSIVE": 1,
};

/** One lock per table, at the strongest mode asked for. */
const locks = (wanted: readonly (readonly [TableIdentity, LockMode])[]): readonly CostItem[] => {
  const found = new Map<string, readonly [TableIdentity, LockMode]>();
  for (const [table, mode] of wanted) {
    const held = found.get(tableKey(table));
    if (!held || strength[mode] > strength[held[1]]) {
      found.set(tableKey(table), [table, mode]);
    }
  }
  return [...found.values()].map(([table, mode]) => ({
    _tag: "Lock",
    blocks: mode === "ACCESS EXCLUSIVE" ? "reads and writes" : "writes",
    mode,
    table,
  }));
};

const tableLock = (table: TableIdentity): readonly CostItem[] =>
  locks([[table, "ACCESS EXCLUSIVE"]]);

/**
 * The locks of `LOCK` on the relations it reaches: a mode weaker than `SHARE` lets writes through,
 * and a temporary table has no other session to block.
 */
export const lockCosts = (
  tables: readonly TableIdentity[],
  mode: TableLockMode,
): readonly CostItem[] =>
  Object.hasOwn(strength, mode)
    ? locks(
        tables
          .filter((table) => table.schema !== temporarySchema)
          .map((table) => [table, mode as LockMode]),
      )
    : [];

/**
 * The lock of `REFRESH MATERIALIZED VIEW`: `EXCLUSIVE` with `CONCURRENTLY`, which lets reads
 * through, `ACCESS EXCLUSIVE` without (ADR 0061 Decision 5.5).
 */
export const refreshLock = (view: TableIdentity, concurrently: boolean): readonly CostItem[] =>
  locks([[view, concurrently ? "EXCLUSIVE" : "ACCESS EXCLUSIVE"]]);

/** The tables that the foreign keys of `table` reference and those of `other` do not. */
const referencedOnlyBy = (
  table: DatabaseTable | undefined,
  other: DatabaseTable | undefined,
): readonly TableIdentity[] => {
  const keys = (of: DatabaseTable | undefined) =>
    (of ? foreignKeyReferences(of) : []).map((key) => ({
      id: JSON.stringify([key.columns, tableKey(key.target)]),
      target: key.target,
    }));
  const kept = new Set(keys(other).map((key) => key.id));
  return keys(table)
    .filter((key) => !kept.has(key.id))
    .map((key) => key.target);
};

/** Built-in functions known not to be volatile; any other may be. */
const stableBuiltins: ReadonlySet<string> = new Set([
  "btrim",
  "concat",
  "length",
  "lower",
  "now",
  "statement_timestamp",
  "substr",
  "substring",
  "transaction_timestamp",
  "upper",
]);

const volatileDefault = (expression: unknown, structure: TypeStructure) => {
  const declared = [
    ...callableFunctions(structure.functions.values()),
    ...structure.declaredExternalFunctions,
  ];
  // A `nextval` default, as of a serial column, is modeled as `NextValue`.
  if (taggedNodes(expression, "NextValue").length) {
    return true;
  }
  return taggedNodes(expression, "FunctionCall").some((call) => {
    const schema = call["schema"];
    const name = call["name"] as string;
    if ((schema === undefined || schema === "pg_catalog") && stableBuiltins.has(name)) {
      return false;
    }
    const found = declared.filter(
      ({ identity }) => identity.name === name && identity.schema === (schema ?? defaultNamespace),
    );
    return !found.length || found.some(({ definition }) => !definition["volatility"]);
  });
};

/** What `ADD COLUMN` does to the existing rows, beyond the constraints it adds. */
const addedColumnCosts = (
  table: TableIdentity,
  column: DatabaseColumn,
  structure: TypeStructure,
): readonly CostItem[] => {
  const of = (kind: string) => column.constraints.find((item) => item.kind === kind);
  const generated = of("Generated");
  const expression = of("Default")?.properties["expression"];
  if (
    of("Identity") ||
    generated?.properties["storage"] === "STORED" ||
    (expression !== undefined && volatileDefault(expression, structure))
  ) {
    return [{ _tag: "Rewrite", table }];
  }
  const filled =
    generated !== undefined || (expression !== undefined && constant(expression as never) !== null);
  return !filled && (of("NotNull") || of("PrimaryKey"))
    ? [{ _tag: "Scan", reason: "not null", table }]
    : [];
};

const scanReasons: Readonly<Record<string, "check" | "foreign key" | "not null">> = {
  Check: "check",
  ForeignKey: "foreign key",
  NotNull: "not null",
};

/** The index builds and validation scans of the constraints `after` has and `before` has not. */
const constraintCosts = (before: DatabaseTable, after: DatabaseTable): readonly CostItem[] => {
  const table = before.identity;
  const had = new Set(namedConstraints(before).map((item) => item.name));
  return namedConstraints(after)
    .filter((item) => !had.has(item.name))
    .flatMap(({ constraint, kind, name }): CostItem[] => {
      // A NOT VALID or NOT ENFORCED constraint scans nothing; VALIDATE scans later.
      if (constraint?.properties["notValid"] === true) {
        return [];
      }
      switch (kind) {
        case "Exclude":
        case "PrimaryKey":
        case "Unique": {
          return [
            { _tag: "IndexBuild", index: name, table },
            { _tag: "Scan", reason: "unique", table },
          ];
        }
        case "Check": {
          return [{ _tag: "Scan", reason: "check", table }];
        }
        case "ForeignKey": {
          return [{ _tag: "Scan", reason: "foreign key", table }];
        }
        case "NotNull": {
          return [];
        }
      }
    });
};

/**
 * The costs of one statement's actions together: PostgreSQL runs their rewrites and scans in one
 * pass (`ATRewriteTables`), so a table is rewritten at most once, a rewritten table is not scanned,
 * and locks merge as `locks` does.
 */
const unionCosts = (items: readonly CostItem[]): readonly CostItem[] => {
  const rewritten = new Set(
    items.flatMap((item) => (item._tag === "Rewrite" ? [tableKey(item.table)] : [])),
  );
  const seen = new Set<string>();
  const others = items.filter((item) => {
    if (
      (item._tag === "Lock" && item.table !== undefined) ||
      (item._tag === "Scan" && rewritten.has(tableKey(item.table)))
    ) {
      return false;
    }
    const id = JSON.stringify(item);
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    return true;
  });
  return [
    ...locks(
      items.flatMap((item) =>
        item._tag === "Lock" && item.table !== undefined
          ? [[item.table, item.mode as LockMode] as const]
          : [],
      ),
    ),
    ...others,
  ];
};

const alterCosts = (
  { actions, schema, table: name }: AlterTable,
  action: AlterTableStatementAction,
  structure: TypeStructure,
): ((steps: readonly StructureStep[]) => readonly CostItem[]) => {
  const key = tableKey(relationIdentity(schema, name));
  const before = structure.relations.get(key);
  // The foreign keys of other tables that CASCADE drops, read before the statement applies.
  const constraint =
    before && action._tag === "DropConstraint"
      ? namedConstraints(before).find((item) => item.name === action.name)
      : undefined;
  const cascaded =
    !before || !("cascade" in action) || !action.cascade
      ? []
      : action._tag === "DropColumn"
        ? columnForeignKeys(structure, before, action.column)
        : constraint
          ? constraintForeignKeys(structure, before, constraint)
          : [];
  // The partition an `ATTACH` or `DETACH` names, and the default partition of the parent, as they are
  // before the statement.
  const partition =
    action._tag === "AttachPartition" || action._tag === "DetachPartition"
      ? structure.relations.get(
          tableKey(relationIdentity(action.partition.schema, action.partition.name)),
        )?.identity
      : undefined;
  const defaultPartition = [...structure.relations.values()].find((item) => {
    const link = partitionLinkOf(item);
    return link !== undefined && link.bound === "default" && tableKey(link.parent) === key;
  })?.identity;
  return (steps) => {
    if (!before) {
      return [];
    }
    const table = before.identity;
    if (skippedAction(before, action, actions)) {
      return [];
    }
    // A renamed table is no longer under its key; no rename has other costs.
    const after = structure.relations.get(key);
    const added = referencedOnlyBy(after, before);
    const own = (mode: LockMode) => [table, mode] as const;
    switch (action._tag) {
      case "AddConstraint": {
        const mode =
          action.constraint._tag === "ForeignKey" ? "SHARE ROW EXCLUSIVE" : "ACCESS EXCLUSIVE";
        return [
          ...locks([own(mode), ...added.map((target) => [target, mode] as const)]),
          ...constraintCosts(before, after!),
        ];
      }
      // The index exists: nothing is built or checked for uniqueness. A primary key makes its
      // columns NOT NULL, which scans unless they are already (ADR 0056 Decision 8).
      case "AddConstraintUsingIndex": {
        const added = action.name ?? action.index;
        const keyed = namedConstraints(after!).find((item) => item.name === added)?.constraint
          ?.properties["columns"];
        const nullable =
          action.key === "PrimaryKey" &&
          before.columns.some(
            (column) =>
              Array.isArray(keyed) &&
              keyed.includes(column.name) &&
              !column.constraints.some(
                (item) =>
                  item.kind === "Identity" ||
                  (item.kind === "NotNull" && item.properties["notValid"] !== true),
              ),
          );
        return [
          ...locks([own("ACCESS EXCLUSIVE")]),
          ...(nullable ? [{ _tag: "Scan", reason: "not null", table } as const] : []),
        ];
      }
      case "AddColumn": {
        const column = after!.columns.find((item) => item.name === action.column.name);
        // IF NOT EXISTS over an existing column adds nothing, unless the statement drops that column
        // first (PostgreSQL's pass order): the add then makes a new column.
        const dropsFirst = actions.some(
          (item) => item._tag === "DropColumn" && item.column === action.column.name,
        );
        const fresh =
          column && (dropsFirst || !before.columns.some((item) => item.name === column.name));
        return [
          ...locks([
            own("ACCESS EXCLUSIVE"),
            ...added.map((target) => [target, "SHARE ROW EXCLUSIVE"] as const),
          ]),
          ...(fresh ? addedColumnCosts(table, column, structure) : []),
          ...constraintCosts(before, after!),
        ];
      }
      // Dropping a foreign key also locks the table it references.
      // With CASCADE, the foreign keys of other tables that go with it lock those tables too.
      case "DropColumn":
      case "DropConstraint": {
        return locks([
          own("ACCESS EXCLUSIVE"),
          ...referencedOnlyBy(before, after).map((target) => [target, "ACCESS EXCLUSIVE"] as const),
          ...cascaded.map(({ table: owner }) => [owner.identity, "ACCESS EXCLUSIVE"] as const),
        ]);
      }
      case "AlterColumnType": {
        const type = (of: DatabaseTable | undefined) =>
          of?.columns.find((item) => item.name === action.column)?.dataType as unknown as DataType;
        const value = steps.find((step) => step._tag === "ColumnConverted")?.value;
        const rewriteFree =
          value?._tag === "Column" ||
          (value?._tag === "Convert" &&
            value.value._tag === "Column" &&
            binaryCoercible(type(before), type(after)));
        return [...tableLock(table), ...(rewriteFree ? [] : [{ _tag: "Rewrite", table } as const])];
      }
      case "SetExpression": {
        return [...tableLock(table), { _tag: "Rewrite", table }];
      }
      // A persistence, access method or tablespace change copies every block; the same value, none.
      case "SetPersistence": {
        const changed =
          (before.options?.[unloggedOption] === true) !==
          (after?.options?.[unloggedOption] === true);
        return [...tableLock(table), ...(changed ? [{ _tag: "Rewrite", table } as const] : [])];
      }
      case "SetAccessMethod": {
        const changed = accessMethodOf(before.options) !== accessMethodOf(after?.options);
        return [...tableLock(table), ...(changed ? [{ _tag: "Rewrite", table } as const] : [])];
      }
      case "SetTablespace": {
        const changed = tablespaceOf(before.options) !== tablespaceOf(after?.options);
        return [...tableLock(table), ...(changed ? [{ _tag: "Rewrite", table } as const] : [])];
      }
      // `ATTACH` takes SHARE UPDATE EXCLUSIVE on the parent, below what a cost reports, and ACCESS
      // EXCLUSIVE on the table and on the default partition (`pg_locks`, PostgreSQL 18.7); it checks
      // the rows of both against the bound, as `ADD CONSTRAINT … CHECK` does (ADR 0056 Decision 5.11).
      case "AttachPartition": {
        const checked = [partition, defaultPartition].flatMap((item) => (item ? [item] : []));
        return [
          ...locks(checked.map((item) => [item, "ACCESS EXCLUSIVE"] as const)),
          ...checked.map((item) => ({ _tag: "Scan", reason: "check", table: item }) as const),
        ];
      }
      // `DETACH` takes ACCESS EXCLUSIVE on the parent, the partition and the default partition and
      // scans nothing. `CONCURRENTLY` takes SHARE UPDATE EXCLUSIVE on the parent and, once the
      // transactions that may read the partition are gone, ACCESS EXCLUSIVE on the partition (checked
      // natively with a second session): `FINALIZE` is that last step.
      case "DetachPartition": {
        const own = partition === undefined ? [] : ([[partition, "ACCESS EXCLUSIVE"]] as const);
        return action.mode === undefined
          ? locks([
              [table, "ACCESS EXCLUSIVE"],
              ...own,
              ...(defaultPartition === undefined
                ? []
                : ([[defaultPartition, "ACCESS EXCLUSIVE"]] as const)),
            ])
          : locks(own);
      }
      // Storage parameters take SHARE UPDATE EXCLUSIVE, below what a cost reports, but for
      // `user_catalog_table`.
      case "SetParameters":
      case "ResetParameters": {
        return parametersLockExclusively(action.parameters) ? tableLock(table) : [];
      }
      // `CLUSTER ON` and `SET WITHOUT CLUSTER` take SHARE UPDATE EXCLUSIVE (`AlterTableGetLockLevel`).
      case "ClusterOn":
      case "SetWithoutCluster": {
        return [];
      }
      // `SET STATISTICS` and the attribute options take SHARE UPDATE EXCLUSIVE too; `SET STORAGE`
      // and `SET COMPRESSION` take ACCESS EXCLUSIVE and rewrite nothing (the default below).
      case "SetStatistics":
      case "SetColumnOptions":
      case "ResetColumnOptions": {
        return [];
      }
      // Trigger states take SHARE ROW EXCLUSIVE (`AlterTableGetLockLevel`), as `CREATE TRIGGER`
      // does, and rewrite and scan nothing.
      case "SetTriggerState": {
        return locks([own("SHARE ROW EXCLUSIVE")]);
      }
      // `VALIDATE CONSTRAINT` takes SHARE UPDATE EXCLUSIVE (below what a cost reports) and scans
      // the rows when the constraint was not valid; a valid one returns early.
      case "ValidateConstraint": {
        const found = namedConstraints(before).find((item) => item.name === action.name);
        const notValid =
          found?.kind === "NotNull"
            ? before.columns
                .find((item) => item.name === found.column)
                ?.constraints.some(
                  (item) => item.kind === "NotNull" && item.properties["notValid"] === true,
                )
            : found?.constraint?.properties["notValid"] === true;
        return notValid && found
          ? [{ _tag: "Scan", reason: scanReasons[found.kind] ?? "check", table }]
          : [];
      }
      // `ALTER CONSTRAINT` takes SHARE ROW EXCLUSIVE; enforcing a foreign key validates it.
      case "AlterConstraint": {
        const found = namedConstraints(before).find((item) => item.name === action.name);
        const enforcing =
          action.enforced === true && found?.constraint?.properties["notEnforced"] === true;
        return [
          ...locks([own("SHARE ROW EXCLUSIVE")]),
          ...(enforcing ? [{ _tag: "Scan", reason: "foreign key", table } as const] : []),
        ];
      }
      case "SetNotNull": {
        return [...tableLock(table), { _tag: "Scan", reason: "not null", table }];
      }
      default: {
        return tableLock(table);
      }
    }
  };
};

/**
 * The costs of an `ALTER DOMAIN` that validates: a SHARE lock and a scan of each table with a
 * column of the domain type (`validateDomainCheckConstraint`, `validateDomainNotNullConstraint`).
 */
const domainScans = (
  structure: TypeStructure,
  key: string,
  reason: "check" | "not null",
): readonly CostItem[] => {
  const tables = [...structure.relations.values()]
    .filter((table) =>
      table.columns.some((column) =>
        typeContains(structure.types, column.dataType, key, new Set(), structure.domains),
      ),
    )
    .map((table) => table.identity);
  return [
    ...locks(tables.map((table) => [table, "SHARE"] as const)),
    ...tables.map((table): CostItem => ({ _tag: "Scan", reason, table })),
  ];
};

/**
 * Reads `statement` before it applies; the returned function gives its costs once it applied, from
 * its content steps. Temporary tables cost nothing: no other session sees them.
 */
export const structureCosts = (
  statement: Statement,
  structure: TypeStructure,
  temporaries: Temporaries,
): ((steps: readonly StructureStep[]) => readonly CostItem[]) => {
  const keyOf = (schema: string | undefined, name: string) =>
    tableKey(relationIdentity(schema, name));
  switch (statement._tag) {
    case "AlterTable": {
      // Each action reads the structure before the statement applies, as one `alterCosts` does.
      // A descendant that an action changes takes the locks and rewrites of the same action on it
      // (ADR 0056 Decision 4.2), from the steps of its own table.
      const actionCosts = applicationOrder(statement).flatMap(({ action }) => [
        alterCosts(statement, action, structure),
        ...reachedTables(
          structure.relations,
          keyOf(statement.schema, statement.table),
          statement,
          action,
        ).map((child) => {
          const { identity } = structure.relations.get(child)!;
          const costs = alterCosts(
            { ...statement, only: true, schema: identity.schema!, table: identity.name },
            action,
            structure,
          );
          return (steps: readonly StructureStep[]) =>
            costs(
              steps.filter(
                (step) =>
                  !("table" in step) ||
                  (step.table.schema === identity.schema && step.table.name === identity.name),
              ),
            );
        }),
      ]);
      // A partitioned table has no storage: PostgreSQL's ATRewriteTables skips it, so a rewrite or a scan
      // is the leaf partitions' (ADR 0056 Decision 5.9). `ATTACH` and `DETACH` have their own costs.
      const storage = (item: CostItem) =>
        (item._tag !== "Rewrite" && item._tag !== "Scan") ||
        !isPartitioned(structure.relations.get(tableKey(item.table)));
      const attachment = statement.actions.some(
        (action) => action._tag === "AttachPartition" || action._tag === "DetachPartition",
      );
      return (steps) =>
        unionCosts(actionCosts.flatMap((costs) => costs(steps))).filter(
          (item) => attachment || storage(item),
        );
    }
    case "AlterIndex": {
      // `SET TABLESPACE` takes ACCESS EXCLUSIVE on the index and copies it; `SET (…)`,
      // `RESET (…)` and `SET STATISTICS` take SHARE UPDATE EXCLUSIVE, which no item reports.
      const found = indexTablespaceOf(structure, statement);
      const target = statement.actions.findLast(
        (action) => action._tag === "SetTablespace",
      )?.tablespace;
      if (found === undefined || target === undefined) {
        return () => [];
      }
      const changed = target !== found.tablespace;
      return () => [
        ...tableLock(found.identity),
        ...(changed ? [{ _tag: "Rewrite", table: found.identity } as const] : []),
      ];
    }
    case "AlterIndexDependsOn": {
      // ACCESS EXCLUSIVE on the index alone, not on its table (`pg_locks`, PostgreSQL 18.7).
      const found = indexTablespaceOf(structure, statement);
      return () => (found === undefined ? [] : tableLock(found.identity));
    }
    case "AlterIndexMoveAll": {
      const moved = movedIndexes(structure, statement);
      return () => [
        ...locks(moved.map((index) => [index, "ACCESS EXCLUSIVE"] as const)),
        ...moved.map((table) => ({ _tag: "Rewrite", table }) as const),
      ];
    }
    case "AlterTableMoveAll": {
      // Each table of the tablespace is rewritten into the new one, under ACCESS EXCLUSIVE.
      const moved = [...structure.relations.values()]
        .filter((table) => movedByAll(table.options, statement))
        .map((table) => table.identity);
      return () => [
        ...locks(moved.map((table) => [table, "ACCESS EXCLUSIVE"] as const)),
        ...moved.map((table) => ({ _tag: "Rewrite", table }) as const),
      ];
    }
    case "AlterMaterializedView": {
      // The actions of a materialized view as `AlterTableGetLockLevel` and `ATRewriteTables` take
      // them (PostgreSQL 18.7): a tablespace or access method change copies the view, a renamed or
      // moved view, its owner and the storage and compression of a column take ACCESS EXCLUSIVE,
      // and the statistics, attribute options and clustering take less than a cost reports.
      const found = structure.views.get(keyOf(statement.schema, statement.name));
      if (found === undefined) {
        return () => [];
      }
      let method = accessMethodOf(found.options);
      let space = tablespaceOf(found.options);
      const items: CostItem[] = [];
      for (const action of statement.actions) {
        switch (action._tag) {
          case "SetAccessMethod": {
            const next = action.method ?? "heap";
            items.push(...tableLock(found.identity));
            if (next !== method) {
              items.push({ _tag: "Rewrite", table: found.identity });
            }
            method = next;
            break;
          }
          case "SetTablespace": {
            items.push(...tableLock(found.identity));
            if (action.tablespace !== space) {
              items.push({ _tag: "Rewrite", table: found.identity });
            }
            space = action.tablespace;
            break;
          }
          case "SetParameters":
          case "ResetParameters":
            items.push(
              ...(parametersLockExclusively(action.parameters) ? tableLock(found.identity) : []),
            );
            break;
          case "ClusterOn":
          case "SetWithoutCluster":
          case "SetStatistics":
          case "SetColumnOptions":
          case "ResetColumnOptions":
            break;
          default:
            items.push(...tableLock(found.identity));
        }
      }
      return () => unionCosts(items);
    }
    case "AlterMaterializedViewDependsOn": {
      const found = structure.views.get(keyOf(statement.schema, statement.name));
      return () => (found === undefined ? [] : tableLock(found.identity));
    }
    case "AlterMaterializedViewMoveAll": {
      // Each materialized view of the tablespace is rewritten into the new one, under ACCESS EXCLUSIVE.
      const moved = [...structure.views.values()]
        .filter((view) => isMaterialized(view) && movedByAll(view.options, statement))
        .map((view) => view.identity);
      return () => [
        ...locks(moved.map((view) => [view, "ACCESS EXCLUSIVE"] as const)),
        ...moved.map((table) => ({ _tag: "Rewrite", table }) as const),
      ];
    }
    // Each domain action that adds a constraint to rows scans the columns of its type under SHARE
    // (PostgreSQL 18.7 `domaincmds.c`). `NOT VALID` scans nothing; a constraint that is valid, or
    // a `NOT NULL` already there, returns before the scan.
    case "AlterDomainAddConstraint": {
      const key = keyOf(statement.schema, statement.name);
      if (statement.constraint._tag === "DomainCheck") {
        return () => (statement.notValid ? [] : domainScans(structure, key, "check"));
      }
      const domain = structure.domains.get(key);
      return () =>
        domain === undefined || notNullOf(domain) ? [] : domainScans(structure, key, "not null");
    }
    case "AlterDomainSetNotNull": {
      const key = keyOf(statement.schema, statement.name);
      const domain = structure.domains.get(key);
      return () =>
        domain === undefined || notNullOf(domain) ? [] : domainScans(structure, key, "not null");
    }
    case "AlterDomainValidateConstraint": {
      const key = keyOf(statement.schema, statement.name);
      const domain = structure.domains.get(key);
      const pending = domain
        ? domainChecks(domain).some(
            (item) => item.name === statement.constraint && item.notValid === true,
          )
        : false;
      return () => (pending ? domainScans(structure, key, "check") : []);
    }
    // `VACUUM FULL` rewrites each table with storage it reaches, under ACCESS EXCLUSIVE: its
    // descendants and partitions unless `ONLY` (PostgreSQL 18). `PROCESS_MAIN false` still rewrites
    // the TOAST table, so it costs the same. The other forms take weaker locks.
    case "Vacuum": {
      if (statement.options?.full !== true) {
        return () => [];
      }
      const { relations, views } = structure;
      const reached =
        statement.tables === undefined
          ? [...relations.keys(), ...views.keys()]
          : statement.tables.flatMap(({ name, only, schema }) => {
              if (temporaryOf(temporaries, schema, name)) {
                return [];
              }
              const key = keyOf(schema, name);
              return only ? [key] : [key, ...treeDescendantKeys(relations, key)];
            });
      const rewritten = reached.flatMap((key) => {
        const table = relations.get(key);
        if (table !== undefined) {
          return isPartitioned(table) || isForeignTable(table) ? [] : [table.identity];
        }
        const view = views.get(key);
        return view !== undefined && isMaterialized(view) ? [view.identity] : [];
      });
      return () =>
        unionCosts(
          rewritten.flatMap((table) => [...tableLock(table), { _tag: "Rewrite", table } as const]),
        );
    }
    // `CLUSTER` rewrites each table it reaches under ACCESS EXCLUSIVE.
    case "Cluster": {
      const { schema, table } = statement;
      const rewritten =
        table !== undefined && temporaryOf(temporaries, schema, table)
          ? []
          : clustered(structure, statement).map((item) => item.table);
      return () =>
        unionCosts(
          rewritten.flatMap((item) => [
            ...tableLock(item),
            { _tag: "Rewrite", table: item } as const,
          ]),
        );
    }
    // `REINDEX` without `CONCURRENTLY` takes SHARE on each table and ACCESS EXCLUSIVE on each
    // index it builds (checked natively).
    case "Reindex": {
      const { concurrently, kind, name, schema } = statement;
      const temporary =
        (kind === "TABLE" || kind === "INDEX") && temporaryOf(temporaries, schema, name!);
      const relations = concurrently || temporary ? [] : reindexed(structure, statement);
      const items = relations.flatMap(({ indexes, table }): CostItem[] => [
        ...locks([[table, "SHARE"]]),
        ...indexes.flatMap((entry): CostItem[] => {
          const index = indexEntryIdentity(structure, entry);
          return [...tableLock(index), { _tag: "IndexBuild", index: index.name, table }];
        }),
      ]);
      return () => unionCosts(items);
    }
    case "CreateTable": {
      const key = keyOf(statement.schema, statement.name);
      const existed = structure.relations.has(key);
      return () =>
        existed
          ? []
          : locks(
              referencedOnlyBy(structure.relations.get(key), undefined)
                .filter((target) => tableKey(target) !== key)
                .map((target) => [target, "SHARE ROW EXCLUSIVE"] as const),
            );
    }
    case "CreateIndex": {
      if (temporaryOf(temporaries, statement.schema, statement.table)) {
        return () => [];
      }
      const table = relationIdentity(statement.schema, statement.table);
      // An unnamed index is always new; its derived name is not known before replay.
      const existed =
        statement.name !== undefined &&
        structure.indexes.has(keyOf(statement.schema, statement.name));
      const key = keyOf(statement.schema, statement.table);
      const owner = structure.relations.get(key);
      // On a partitioned table, a build per leaf partition and a SHARE lock on each partition: the
      // tables of the tree hold the storage, the partitioned ones hold none. `ON ONLY` builds nothing.
      if (owner !== undefined && isPartitioned(owner)) {
        const tree = statement.only
          ? []
          : partitionKeys(structure.relations, key).flatMap((child) => {
              const found = structure.relations.get(child);
              return found === undefined ? [] : [found];
            });
        const leaves = tree.filter((child) => !isPartitioned(child));
        const builds: readonly CostItem[] = existed
          ? []
          : leaves.flatMap((leaf): CostItem[] => [
              {
                _tag: "IndexBuild",
                index: derivedIndexName(leaf.name, statement.terms, statement.include, () => false),
                table: leaf.identity,
              },
              ...(statement.unique
                ? [{ _tag: "Scan", reason: "unique", table: leaf.identity } as const]
                : []),
            ]);
        return () => [
          ...locks(
            [table, ...tree.map((child) => child.identity)].map((item) => [item, "SHARE"] as const),
          ),
          ...builds,
        ];
      }
      // CONCURRENTLY takes a weaker lock than SHARE.
      const lock = statement.concurrently ? [] : locks([[table, "SHARE"]]);
      const build: readonly CostItem[] = existed
        ? []
        : [
            {
              _tag: "IndexBuild",
              index:
                statement.name ??
                derivedIndexName(statement.table, statement.terms, statement.include, () => false),
              table,
            },
            ...(statement.unique ? [{ _tag: "Scan", reason: "unique", table } as const] : []),
          ];
      return () => [...lock, ...build];
    }
    case "DropIndex": {
      // One lock per table of the dropped indexes; CONCURRENTLY takes none.
      const tables = statement.indexes.flatMap(({ name, schema }) => {
        const found = structure.indexes.get(keyOf(schema, name));
        const table =
          found &&
          (structure.relations.get(found.table) ?? structure.views.get(found.table))?.identity;
        return table ? [table] : [];
      });
      // CASCADE also drops the foreign keys that need an index, which locks their tables.
      const found = statement.indexes.flatMap(({ name, schema }) => {
        const index = structure.indexes.get(keyOf(schema, name));
        return index ? [index] : [];
      });
      const dropped = new Set(found.map((item) => item.index));
      const cascaded = statement.cascade
        ? found.flatMap(({ index, table }) => {
            const owner = structure.relations.get(table);
            return owner
              ? foreignKeysNeeding(structure, owner, index, dropped).map(
                  (item) => item.table.identity,
                )
              : [];
          })
        : [];
      const wanted = [...tables, ...cascaded].map((table) => [table, "ACCESS EXCLUSIVE"] as const);
      return () => (statement.concurrently ? [] : locks(wanted));
    }
    case "DropTable": {
      const dropped = statement.tables.flatMap(({ name, schema }) => {
        const table = temporaryOf(temporaries, schema, name)
          ? undefined
          : structure.relations.get(keyOf(schema, name));
        return table ? [table] : [];
      });
      // CASCADE also drops the foreign keys of other tables that reference them, which locks those.
      const keys = new Set(dropped.map((table) => tableKey(table.identity)));
      const cascaded = statement.cascade
        ? [...structure.relations.values()].filter(
            (table) =>
              !keys.has(tableKey(table.identity)) &&
              foreignKeyReferences(table).some((key) => keys.has(tableKey(key.target))),
          )
        : [];
      const wanted = [
        ...dropped.flatMap((table) => [table.identity, ...referencedOnlyBy(table, undefined)]),
        ...cascaded.map((table) => table.identity),
      ].map((table) => [table, "ACCESS EXCLUSIVE"] as const);
      return () => locks(wanted);
    }
    case "AlterTriggerDependsOn":
    case "AlterTriggerRename":
    case "CreateTrigger":
    case "DropTrigger": {
      const table = structure.relations.get(keyOf(statement.schema, statement.table))?.identity;
      // ALTER TRIGGER takes the table's ACCESS EXCLUSIVE lock (renametrig, ExecAlterObjectDependsStmt).
      const mode = statement._tag === "CreateTrigger" ? "SHARE ROW EXCLUSIVE" : "ACCESS EXCLUSIVE";
      return () => (table ? locks([[table, mode]]) : []);
    }
    default: {
      return () => [];
    }
  }
};
