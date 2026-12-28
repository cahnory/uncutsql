// What PostgreSQL refuses in a read-only transaction (25006, ADR 0075 Decision 3.5, planner
// decision T8): `ClassifyUtilityCommandAsReadOnly` for utility statements, `ExecCheckXactReadOnly`
// for the tables a query writes or locks.
import { isRecord } from "@uncutsql/core/utils";

import type { Query } from "../codecs/query/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { commandTag } from "./command-tags.ts";
import { copiedStatement } from "./copy.ts";

/** The diagnostic of a statement refused in a read-only transaction. */
export const readOnlyTransaction = "ReadOnlyTransaction";

/**
 * How PostgreSQL treats each statement in a read-only transaction. `utility` is refused whatever
 * it names, temporary objects too; `rows` when it writes or locks a table that is not temporary;
 * `position`, a `setval()`, when the sequence is not temporary. `ALTER SYSTEM` is accepted: it
 * changes nothing of the database. A new statement does not type without an entry.
 */
const readOnlyKinds: Readonly<
  Record<Statement["_tag"], "accepted" | "position" | "rows" | "utility">
> = {
  AlterCollationOwner: "utility",
  AlterCollationRefreshVersion: "utility",
  AlterCollationRename: "utility",
  AlterCollationSetSchema: "utility",
  AlterConversionOwner: "utility",
  AlterConversionRename: "utility",
  AlterConversionSetSchema: "utility",
  AlterDatabase: "utility",
  AlterDatabaseOwner: "utility",
  AlterDatabaseRefreshCollationVersion: "utility",
  AlterDatabaseRename: "utility",
  AlterDatabaseSetting: "utility",
  AlterDatabaseTablespace: "utility",
  AlterDefaultPrivileges: "utility",
  AlterDomainAddConstraint: "utility",
  AlterDomainDropConstraint: "utility",
  AlterDomainDropDefault: "utility",
  AlterDomainDropNotNull: "utility",
  AlterDomainOwner: "utility",
  AlterDomainRename: "utility",
  AlterDomainRenameConstraint: "utility",
  AlterDomainSetDefault: "utility",
  AlterDomainSetNotNull: "utility",
  AlterDomainSetSchema: "utility",
  AlterDomainValidateConstraint: "utility",
  AlterEventTriggerOwner: "utility",
  AlterEventTriggerRename: "utility",
  AlterEventTriggerState: "utility",
  AlterExtensionMember: "utility",
  AlterExtensionSetSchema: "utility",
  AlterExtensionUpdate: "utility",
  AlterForeignDataWrapper: "utility",
  AlterForeignDataWrapperOwner: "utility",
  AlterForeignDataWrapperRename: "utility",
  AlterFunction: "utility",
  AlterFunctionDependsOn: "utility",
  AlterFunctionOwner: "utility",
  AlterFunctionRename: "utility",
  AlterFunctionSetSchema: "utility",
  AlterGroupMembers: "utility",
  AlterIndex: "utility",
  AlterIndexAttach: "utility",
  AlterIndexDependsOn: "utility",
  AlterIndexMoveAll: "utility",
  AlterIndexRename: "utility",
  AlterLanguageOwner: "utility",
  AlterLanguageRename: "utility",
  AlterLargeObject: "utility",
  AlterMaterializedView: "utility",
  AlterMaterializedViewDependsOn: "utility",
  AlterMaterializedViewMoveAll: "utility",
  AlterOperatorClassOwner: "utility",
  AlterOperatorClassRename: "utility",
  AlterOperatorClassSetSchema: "utility",
  AlterOperatorFamilyAdd: "utility",
  AlterOperatorFamilyDrop: "utility",
  AlterOperatorFamilyOwner: "utility",
  AlterOperatorFamilyRename: "utility",
  AlterOperatorFamilySetSchema: "utility",
  AlterOperatorOwner: "utility",
  AlterOperatorSet: "utility",
  AlterOperatorSetSchema: "utility",
  AlterPolicyChange: "utility",
  AlterPolicyRename: "utility",
  AlterPublicationObjects: "utility",
  AlterPublicationOwner: "utility",
  AlterPublicationParameters: "utility",
  AlterPublicationRename: "utility",
  AlterRole: "utility",
  AlterRoleRename: "utility",
  AlterRoleSetting: "utility",
  AlterRuleRename: "utility",
  AlterSchemaOwner: "utility",
  AlterSchemaRename: "utility",
  AlterSequenceOptions: "utility",
  AlterSequenceOwner: "utility",
  AlterSequenceRename: "utility",
  AlterSequenceSetPersistence: "utility",
  AlterSequenceSetSchema: "utility",
  AlterServer: "utility",
  AlterServerOwner: "utility",
  AlterServerRename: "utility",
  AlterStatisticsOwner: "utility",
  AlterStatisticsRename: "utility",
  AlterStatisticsSetSchema: "utility",
  AlterStatisticsSetTarget: "utility",
  AlterSubscriptionConnection: "utility",
  AlterSubscriptionOwner: "utility",
  AlterSubscriptionParameters: "utility",
  AlterSubscriptionPublications: "utility",
  AlterSubscriptionRefresh: "utility",
  AlterSubscriptionRename: "utility",
  AlterSubscriptionSkip: "utility",
  AlterSubscriptionState: "utility",
  AlterSystem: "accepted",
  AlterTable: "utility",
  AlterTableMoveAll: "utility",
  AlterTablespaceOptions: "utility",
  AlterTablespaceOwner: "utility",
  AlterTablespaceRename: "utility",
  AlterTextSearchDictionary: "utility",
  AlterTextSearchMapping: "utility",
  AlterTextSearchOwner: "utility",
  AlterTextSearchRename: "utility",
  AlterTextSearchSetSchema: "utility",
  AlterTriggerDependsOn: "utility",
  AlterTriggerRename: "utility",
  AlterTypeAddValue: "utility",
  AlterTypeAttributes: "utility",
  AlterTypeOwner: "utility",
  AlterTypeRename: "utility",
  AlterTypeRenameAttribute: "utility",
  AlterTypeRenameValue: "utility",
  AlterTypeSet: "utility",
  AlterTypeSetSchema: "utility",
  AlterUserMapping: "utility",
  AlterView: "utility",
  Analyze: "accepted",
  Begin: "accepted",
  Call: "accepted",
  Checkpoint: "accepted",
  CloseAllCursors: "accepted",
  CloseCursor: "accepted",
  Cluster: "accepted",
  CommentOn: "utility",
  Commit: "accepted",
  CommitPrepared: "accepted",
  CopyFrom: "rows",
  CopyTo: "rows",
  CreateAccessMethod: "utility",
  CreateAggregate: "utility",
  CreateBaseType: "utility",
  CreateCast: "utility",
  CreateCollation: "utility",
  CreateCollationFrom: "utility",
  CreateCompositeType: "utility",
  CreateConversion: "utility",
  CreateDatabase: "utility",
  CreateDomain: "utility",
  CreateEnumType: "utility",
  CreateEventTrigger: "utility",
  CreateExtension: "utility",
  CreateForeignDataWrapper: "utility",
  CreateForeignTable: "utility",
  CreateFunction: "utility",
  CreateIndex: "utility",
  CreateLanguage: "utility",
  CreateOperator: "utility",
  CreateOperatorClass: "utility",
  CreateOperatorFamily: "utility",
  CreatePolicy: "utility",
  CreatePublication: "utility",
  CreateRangeType: "utility",
  CreateRole: "utility",
  CreateRule: "utility",
  CreateSchema: "utility",
  CreateSequence: "utility",
  CreateServer: "utility",
  CreateShellType: "utility",
  CreateStatistics: "utility",
  CreateSubscription: "utility",
  CreateTable: "utility",
  CreateTableAs: "utility",
  CreateTablespace: "utility",
  CreateTemporaryTable: "utility",
  CreateTextSearchConfiguration: "utility",
  CreateTextSearchDictionary: "utility",
  CreateTextSearchParser: "utility",
  CreateTextSearchTemplate: "utility",
  CreateTransform: "utility",
  CreateTrigger: "utility",
  CreateUserMapping: "utility",
  CreateView: "utility",
  Deallocate: "accepted",
  DeallocateAll: "accepted",
  // The row lock of the query is checked as a query's (PGS-04-4).
  DeclareCursor: "rows",
  DeclareExternalDatabase: "accepted",
  DeclareExternalExtension: "accepted",
  DeclareExternalForeignDataWrapper: "accepted",
  DeclareExternalFunction: "accepted",
  DeclareExternalPublication: "accepted",
  DeclareExternalRole: "accepted",
  DeclareExternalServer: "accepted",
  DeclareExternalTable: "accepted",
  DeclareExternalTablespace: "accepted",
  DeclareExternalType: "accepted",
  Delete: "rows",
  Discard: "accepted",
  Do: "accepted",
  DropAccessMethod: "utility",
  DropCast: "utility",
  DropCollation: "utility",
  DropConversion: "utility",
  DropDatabase: "utility",
  DropDomain: "utility",
  DropEventTrigger: "utility",
  DropExtension: "utility",
  DropForeignDataWrapper: "utility",
  DropForeignTable: "utility",
  DropFunction: "utility",
  DropIndex: "utility",
  DropLanguage: "utility",
  DropOperator: "utility",
  DropOperatorClass: "utility",
  DropOperatorFamily: "utility",
  DropOwned: "utility",
  DropPolicy: "utility",
  DropPublication: "utility",
  DropRole: "utility",
  DropRule: "utility",
  DropSchema: "utility",
  DropSequence: "utility",
  DropServer: "utility",
  DropStatistics: "utility",
  DropSubscription: "utility",
  DropTable: "utility",
  DropTablespace: "utility",
  DropTextSearch: "utility",
  DropTransform: "utility",
  DropTrigger: "utility",
  DropType: "utility",
  DropUserMapping: "utility",
  DropView: "utility",
  Execute: "accepted",
  // What it explains does not run; with `ANALYZE`, replay reads the statement in its place.
  Explain: "accepted",
  Fetch: "accepted",
  GrantPrivileges: "utility",
  GrantRole: "utility",
  ImportForeignSchema: "utility",
  Insert: "rows",
  Listen: "accepted",
  Load: "accepted",
  LockTable: "accepted",
  Merge: "rows",
  Notify: "accepted",
  Prepare: "accepted",
  PrepareTransaction: "accepted",
  QueryStatement: "rows",
  ReassignOwned: "utility",
  RefreshMaterializedView: "utility",
  Reindex: "accepted",
  Release: "accepted",
  ResetAllSettings: "accepted",
  ResetRole: "accepted",
  ResetSessionAuthorization: "accepted",
  ResetSetting: "accepted",
  RevokePrivileges: "utility",
  RevokeRole: "utility",
  Rollback: "accepted",
  RollbackPrepared: "accepted",
  Savepoint: "accepted",
  SecurityLabel: "utility",
  SequencePositionCopy: "position",
  SetConstraints: "accepted",
  SetRole: "accepted",
  SetSessionAuthorization: "accepted",
  SetSessionCharacteristics: "accepted",
  SetSetting: "accepted",
  SetTransaction: "accepted",
  ShowAllSettings: "accepted",
  ShowSetting: "accepted",
  Truncate: "utility",
  Unlisten: "accepted",
  Update: "rows",
  Vacuum: "accepted",
};

/** A table as a statement names it. */
interface Named {
  readonly name: string;
  readonly schema?: string | undefined;
}

type Node = Readonly<Record<string, unknown>>;

/**
 * The relations of a `FROM` item that a locking clause locks, each with the names `OF` reaches it
 * by: a reference to a CTE is not locked, and every table of a subquery is.
 */
const lockable = (
  item: unknown,
  ctes: ReadonlySet<string>,
): readonly { readonly of: string; readonly relation: Named }[] => {
  if (!isRecord(item)) {
    return [];
  }
  switch (item["_tag"]) {
    case "TableReference": {
      const { alias, schema, table } = item as { alias?: string; schema?: string; table: string };
      return schema === undefined && ctes.has(table)
        ? []
        : [{ of: alias ?? table, relation: { name: table, schema } }];
    }
    case "DerivedTable": {
      const query = item["query"] as Query;
      const inner = new Set([...ctes, ...(query.with ?? []).map((cte) => cte.name)]);
      const of = item["alias"] as string;
      return lockable(fromOf(query), inner).map(({ relation }) => ({ of, relation }));
    }
    case "FromList":
      return (item["items"] as readonly unknown[]).flatMap((each) => lockable(each, ctes));
    case "Join":
      return [...lockable(item["left"], ctes), ...lockable(item["right"], ctes)];
    default:
      return [];
  }
};

const fromOf = ({ body }: Query): unknown =>
  body._tag === "TableBody" ? body.relation : body._tag === "SelectCore" ? body.from : undefined;

/**
 * The strength of the first locking clause of `query` itself that marks rows: one that reaches a
 * table, view or subquery of its own `FROM`. A CTE reference is not locked, and a locking clause
 * inside a subquery is the subquery's.
 */
export const markedStrength = (query: Query): string | undefined => {
  const ctes = new Set((query.with ?? []).map((cte) => cte.name));
  const marked = (item: unknown): readonly string[] => {
    if (!isRecord(item)) {
      return [];
    }
    if (item["_tag"] === "DerivedTable") {
      return [item["alias"] as string];
    }
    if (item["_tag"] === "FromList") {
      return (item["items"] as readonly unknown[]).flatMap(marked);
    }
    return item["_tag"] === "Join"
      ? [...marked(item["left"]), ...marked(item["right"])]
      : lockable(item, ctes).map(({ of }) => of);
  };
  const names = marked(fromOf(query));
  return query.locking?.find(({ of }) =>
    names.some((name) => of === undefined || of.includes(name)),
  )?.strength;
};

/**
 * The tables that `statement` writes, its data-modifying CTEs included, and the ones its locking
 * clauses lock, with the strength of the first.
 */
const touched = (statement: Statement) => {
  const tables: Named[] = [];
  const locked: { readonly relation: Named; readonly strength: string }[] = [];
  const visit = (node: unknown, ctes: ReadonlySet<string>): void => {
    if (Array.isArray(node)) {
      node.forEach((item) => visit(item, ctes));
      return;
    }
    if (!isRecord(node)) {
      return;
    }
    const found = (node as Node)["with"] as readonly { readonly name: string }[] | undefined;
    const inner = Array.isArray(found) ? new Set([...ctes, ...found.map((cte) => cte.name)]) : ctes;
    switch (node["_tag"]) {
      case "CopyFrom":
      case "Delete":
      case "Insert":
      case "Merge":
      case "Update":
        tables.push(node as unknown as Named);
        break;
      case "Query": {
        const query = node as unknown as Query;
        for (const { of, strength } of query.locking ?? []) {
          for (const item of lockable(fromOf(query), inner)) {
            if (of === undefined || of.includes(item.of)) {
              locked.push({ relation: item.relation, strength });
            }
          }
        }
        break;
      }
    }
    Object.values(node).forEach((item) => visit(item, inner));
  };
  visit(statement, new Set());
  return { locked, tables };
};

/** The refusal of a statement in a read-only transaction. */
export interface ReadOnlyRefusal {
  /** PostgreSQL parses and analyzes the statement first: its other refusals replace this one. */
  readonly checkedFirst?: true;
  readonly message: string;
}

/**
 * How PostgreSQL refuses `statement` in a read-only transaction, if it does. `written` is the
 * statement as the document writes it, before replay reads it as another. `explained` says that it
 * runs under `EXPLAIN ANALYZE`.
 */
export const readOnlyRefusal = (
  statement: Statement,
  written: Statement,
  isTemporary: (table: Named) => boolean,
  explained = false,
): ReadOnlyRefusal | undefined => {
  const refused = (what: string) => `cannot execute ${what} in a read-only transaction`;
  if (written._tag === "SequencePositionCopy") {
    return isTemporary(written.target)
      ? undefined
      : { checkedFirst: true, message: refused("setval()") };
  }
  // Under `EXPLAIN ANALYZE` only the executor checks: the relation is created read-only too.
  if (explained && (statement._tag === "CreateTableAs" || statement._tag === "CreateView")) {
    const query = { _tag: "QueryStatement" as const, query: statement.query as Query };
    return readOnlyRefusal(query, query, isTemporary);
  }
  // `COPY (query) TO` is refused where its query is, and as it.
  const copied = copiedStatement(statement);
  if (copied !== statement) {
    return readOnlyRefusal(copied, copied, isTemporary);
  }
  switch (readOnlyKinds[statement._tag]) {
    case "utility":
      return {
        message: refused(written._tag === "QueryStatement" ? "SELECT INTO" : commandTag(statement)),
      };
    case "rows": {
      const { locked, tables } = touched(statement);
      const lock = locked.find((item) => !isTemporary(item.relation));
      if (lock === undefined && tables.every(isTemporary)) {
        return undefined;
      }
      // A cursor is refused as its query is.
      const what =
        statement._tag !== "QueryStatement" && statement._tag !== "DeclareCursor"
          ? commandTag(statement)
          : lock === undefined
            ? "SELECT"
            : `SELECT FOR ${lock.strength}`;
      return { checkedFirst: true, message: refused(what) };
    }
    default:
      return undefined;
  }
};
