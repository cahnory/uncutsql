// What the body of a migration may run (ADR 0075 Decisions 13.1, 13.2 and 13.4, planner decisions
// W1 to W5): a function of the statement's AST.
import { settingEffects } from "@uncutsql/postgresql";
import type { Statement } from "@uncutsql/postgresql";

const sessionSetting = "a session setting outlives the transaction";

const driverTransaction = "the driver runs the migration READ COMMITTED, read-write: remove it";

const twoPhase =
  "two-phase commit hands the migration's outcome to another session, so remove it from the migration";

const driverSession = "it changes the session state of the driver's connection: remove it";

const unmanaged = "large objects are outside the managed schema: remove it";

const external = "DECLARE EXTERNAL declares an object to replay, which PostgreSQL does not run";

const slot = "whose slot the driver cannot inspect or resume";

const noTransactionBlock = (form: string) => `${form} cannot run in a transaction block`;

/** A form that is a step (planner decision Y1). */
const step = (form: string) => `${noTransactionBlock(form)}: write it after COMMIT`;

const clusterObject = (form: string) =>
  `${form} changes a cluster object around the managed database, which inspection does not see`;

const roleSwitch = (form: string) =>
  `${form} changes the role of the later statements, and a migration runs as one role`;

/** Why no `SET`, `SET LOCAL` or `RESET` of the parameter `name` may run, or `undefined`. */
const parameterRefusal = (name: string): string | undefined => {
  const lower = name.toLowerCase();
  if (/^(?:default_)?transaction_(?:isolation|read_only|deferrable)$/.test(lower)) {
    return driverTransaction;
  }
  return lower === "client_encoding"
    ? "the driver sends and reads UTF-8: remove the client_encoding change"
    : undefined;
};

/** Why `SET` (without `local`) or `SET LOCAL` of `name` may not run, or `undefined`. */
const setRefusal = (name: string, local: boolean): string | undefined =>
  parameterRefusal(name) ?? (local ? undefined : `${sessionSetting}: write SET LOCAL`);

/** The `set_config` calls of a data statement, as the `SET` or `SET LOCAL` each stands for. */
const setConfigRefusal = (statement: Statement): string | undefined => {
  const { changes, roles } = settingEffects(statement);
  const [role] = roles;
  if (role !== undefined) {
    return roleSwitch(role._tag === "SetRole" ? "SET ROLE" : "SET SESSION AUTHORIZATION");
  }
  return changes
    .map(({ local, name }) => (name === null ? undefined : setRefusal(name, local)))
    .find((reason) => reason !== undefined);
};

/** `EXPLAIN` or `PREPARE`: the outcome of the statement it holds. */
const heldRefusal = (
  statement: Extract<Statement, { readonly _tag: "Explain" | "Prepare" }>,
): string | undefined => {
  const held = statement.statement;
  // `EXPLAIN ANALYZE` runs a materialized view's query outside the view's own settings scope.
  return held._tag === "CreateView"
    ? setConfigRefusal({ _tag: "QueryStatement", query: held.query })
    : bodyRefusal(held);
};

/** Why `DETACH PARTITION … FINALIZE` never runs in a migration (planner decision Y9). */
export const finalizeReason =
  "apply completes an interrupted DETACH PARTITION ... CONCURRENTLY itself";

/** The `CONCURRENTLY` or `FINALIZE` of a `DETACH PARTITION` among the actions. */
export const detachMode = ({ actions }: Extract<Statement, { readonly _tag: "AlterTable" }>) =>
  actions
    .map((action) => (action._tag === "DetachPartition" ? action.mode : undefined))
    .find((found) => found !== undefined);

/**
 * Why `statement` may not run between `BEGIN` and `COMMIT`, or `undefined` for an allowed one.
 * The reason says why and, where there is one, what to write instead.
 */
export const bodyRefusal = (statement: Statement): string | undefined => {
  switch (statement._tag) {
    case "Explain":
    case "Prepare":
      return heldRefusal(statement);

    case "CreateTableAs":
    case "DeclareCursor":
      return statement._tag === "DeclareCursor" && statement.hold === true
        ? "a cursor WITH HOLD outlives the transaction: remove WITH HOLD"
        : setConfigRefusal(statement);
    case "Delete":
    case "Insert":
    case "Merge":
    case "QueryStatement":
    case "Update":
      return setConfigRefusal(statement);

    case "Begin":
    case "Commit":
      return "the driver owns the transaction: remove it";
    case "Rollback":
      return statement.to === undefined
        ? "the driver owns the transaction: remove it, or write ROLLBACK TO SAVEPOINT"
        : undefined;
    case "SetTransaction":
    case "SetSessionCharacteristics":
      return driverTransaction;
    case "PrepareTransaction":
    case "CommitPrepared":
    case "RollbackPrepared":
      return twoPhase;

    case "SetSetting":
      return setRefusal(statement.name, statement.local === true);
    case "ResetSetting":
      return (
        parameterRefusal(statement.name) ?? `${sessionSetting}: write SET LOCAL name TO DEFAULT`
      );
    case "ResetAllSettings":
      return `${sessionSetting}: write SET LOCAL name TO DEFAULT`;
    case "SetRole":
      return roleSwitch("SET ROLE");
    case "ResetRole":
      return roleSwitch("RESET ROLE");
    case "SetSessionAuthorization":
      return roleSwitch("SET SESSION AUTHORIZATION");
    case "ResetSessionAuthorization":
      return roleSwitch("RESET SESSION AUTHORIZATION");

    case "Listen":
    case "Unlisten":
    case "Load":
    case "Discard":
      return driverSession;
    case "CopyFrom":
    case "CopyTo":
      return "COPY moves data the migration does not carry: write INSERT ... VALUES or INSERT ... SELECT; for pg_dump output, use --inserts";

    case "Checkpoint":
      return "CHECKPOINT acts on the whole server: remove it";
    case "Vacuum":
      return step("VACUUM");
    case "Cluster":
      return statement.table === undefined ? step("CLUSTER without a table") : undefined;
    case "Reindex":
      if (statement.concurrently === true) {
        return statement.kind === "SYSTEM"
          ? "cannot reindex system catalogs concurrently"
          : step("REINDEX ... CONCURRENTLY");
      }
      return statement.kind === "INDEX" || statement.kind === "TABLE"
        ? undefined
        : step(`REINDEX ${statement.kind}`);
    case "CreateIndex":
      return statement.concurrently === true ? step("CREATE INDEX CONCURRENTLY") : undefined;
    case "DropIndex":
      return statement.concurrently === true ? step("DROP INDEX CONCURRENTLY") : undefined;
    case "AlterTable": {
      const mode = detachMode(statement);
      if (mode === "CONCURRENTLY") {
        return step("ALTER TABLE ... DETACH PARTITION ... CONCURRENTLY");
      }
      return mode === "FINALIZE" ? finalizeReason : undefined;
    }

    case "CreateSubscription":
      return statement.parameters?.connect === false || statement.parameters?.createSlot === false
        ? undefined
        : `CREATE SUBSCRIPTION creates a replication slot on the publisher, ${slot}: write connect = false or create_slot = false`;
    case "AlterSubscriptionRefresh":
      return `ALTER SUBSCRIPTION ... REFRESH PUBLICATION reads the publisher, ${slot}`;
    case "AlterSubscriptionPublications":
      return statement.refresh === false
        ? undefined
        : `ALTER SUBSCRIPTION ... SET | ADD | DROP PUBLICATION refreshes from the publisher, ${slot}: write refresh = false`;
    case "AlterSubscriptionParameters":
      if (statement.parameters.failover !== undefined) {
        return `ALTER SUBSCRIPTION ... SET (failover) changes the slot on the publisher, ${slot}`;
      }
      return statement.parameters.twoPhase === false
        ? `ALTER SUBSCRIPTION ... SET (two_phase = false) changes the slot on the publisher, ${slot}`
        : undefined;

    case "CreateDatabase":
      return clusterObject("CREATE DATABASE");
    case "DropDatabase":
      return clusterObject("DROP DATABASE");
    case "AlterDatabaseTablespace":
      return clusterObject("ALTER DATABASE ... SET TABLESPACE");
    case "CreateTablespace":
      return clusterObject("CREATE TABLESPACE");
    case "DropTablespace":
      return clusterObject("DROP TABLESPACE");
    case "AlterSystem":
      return clusterObject("ALTER SYSTEM");

    case "Do":
    case "Call":
      return "replay cannot read what it runs: write the statements directly";
    case "ImportForeignSchema":
      return "the tables it creates come from the foreign server: write CREATE FOREIGN TABLE";
    case "AlterLargeObject":
      return unmanaged;
    case "CommentOn":
    case "SecurityLabel":
      return statement.target.kind === "LARGE OBJECT" ? unmanaged : undefined;
    case "DeclareExternalDatabase":
    case "DeclareExternalExtension":
    case "DeclareExternalForeignDataWrapper":
    case "DeclareExternalFunction":
    case "DeclareExternalPublication":
    case "DeclareExternalRole":
    case "DeclareExternalServer":
    case "DeclareExternalTable":
    case "DeclareExternalTablespace":
    case "DeclareExternalType":
      return external;

    case "AlterCollationOwner":
    case "AlterCollationRefreshVersion":
    case "AlterCollationRename":
    case "AlterCollationSetSchema":
    case "AlterConversionOwner":
    case "AlterConversionRename":
    case "AlterConversionSetSchema":
    case "AlterDatabase":
    case "AlterDatabaseOwner":
    case "AlterDatabaseRefreshCollationVersion":
    case "AlterDatabaseRename":
    case "AlterDatabaseSetting":
    case "AlterDefaultPrivileges":
    case "AlterDomainAddConstraint":
    case "AlterDomainDropConstraint":
    case "AlterDomainDropDefault":
    case "AlterDomainDropNotNull":
    case "AlterDomainOwner":
    case "AlterDomainRename":
    case "AlterDomainRenameConstraint":
    case "AlterDomainSetDefault":
    case "AlterDomainSetNotNull":
    case "AlterDomainSetSchema":
    case "AlterDomainValidateConstraint":
    case "AlterEventTriggerOwner":
    case "AlterEventTriggerRename":
    case "AlterEventTriggerState":
    case "AlterExtensionMember":
    case "AlterExtensionSetSchema":
    case "AlterExtensionUpdate":
    case "AlterForeignDataWrapper":
    case "AlterForeignDataWrapperOwner":
    case "AlterForeignDataWrapperRename":
    case "AlterFunction":
    case "AlterFunctionDependsOn":
    case "AlterFunctionOwner":
    case "AlterFunctionRename":
    case "AlterFunctionSetSchema":
    case "AlterGroupMembers":
    case "AlterIndex":
    case "AlterIndexAttach":
    case "AlterIndexDependsOn":
    case "AlterIndexMoveAll":
    case "AlterIndexRename":
    case "AlterLanguageOwner":
    case "AlterLanguageRename":
    case "AlterMaterializedView":
    case "AlterMaterializedViewDependsOn":
    case "AlterMaterializedViewMoveAll":
    case "AlterOperatorClassOwner":
    case "AlterOperatorClassRename":
    case "AlterOperatorClassSetSchema":
    case "AlterOperatorFamilyAdd":
    case "AlterOperatorFamilyDrop":
    case "AlterOperatorFamilyOwner":
    case "AlterOperatorFamilyRename":
    case "AlterOperatorFamilySetSchema":
    case "AlterOperatorOwner":
    case "AlterOperatorSet":
    case "AlterOperatorSetSchema":
    case "AlterPolicyChange":
    case "AlterPolicyRename":
    case "AlterPublicationObjects":
    case "AlterPublicationOwner":
    case "AlterPublicationParameters":
    case "AlterPublicationRename":
    case "AlterRole":
    case "AlterRoleRename":
    case "AlterRoleSetting":
    case "AlterRuleRename":
    case "AlterSchemaOwner":
    case "AlterSchemaRename":
    case "AlterSequenceOptions":
    case "AlterSequenceOwner":
    case "AlterSequenceRename":
    case "AlterSequenceSetPersistence":
    case "AlterSequenceSetSchema":
    case "AlterServer":
    case "AlterServerOwner":
    case "AlterServerRename":
    case "AlterStatisticsOwner":
    case "AlterStatisticsRename":
    case "AlterStatisticsSetSchema":
    case "AlterStatisticsSetTarget":
    case "AlterSubscriptionConnection":
    case "AlterSubscriptionOwner":
    case "AlterSubscriptionRename":
    case "AlterSubscriptionSkip":
    case "AlterSubscriptionState":
    case "AlterTableMoveAll":
    case "AlterTablespaceOptions":
    case "AlterTablespaceOwner":
    case "AlterTablespaceRename":
    case "AlterTextSearchDictionary":
    case "AlterTextSearchMapping":
    case "AlterTextSearchOwner":
    case "AlterTextSearchRename":
    case "AlterTextSearchSetSchema":
    case "AlterTriggerDependsOn":
    case "AlterTriggerRename":
    case "AlterTypeAddValue":
    case "AlterTypeAttributes":
    case "AlterTypeOwner":
    case "AlterTypeRename":
    case "AlterTypeRenameAttribute":
    case "AlterTypeRenameValue":
    case "AlterTypeSet":
    case "AlterTypeSetSchema":
    case "AlterUserMapping":
    case "AlterView":
    case "Analyze":
    case "CloseAllCursors":
    case "CloseCursor":
    case "CreateAccessMethod":
    case "CreateAggregate":
    case "CreateBaseType":
    case "CreateCast":
    case "CreateCollation":
    case "CreateCollationFrom":
    case "CreateCompositeType":
    case "CreateConversion":
    case "CreateDomain":
    case "CreateEnumType":
    case "CreateEventTrigger":
    case "CreateExtension":
    case "CreateForeignDataWrapper":
    case "CreateForeignTable":
    case "CreateFunction":
    case "CreateLanguage":
    case "CreateOperator":
    case "CreateOperatorClass":
    case "CreateOperatorFamily":
    case "CreatePolicy":
    case "CreatePublication":
    case "CreateRangeType":
    case "CreateRole":
    case "CreateRule":
    case "CreateSchema":
    case "CreateSequence":
    case "CreateServer":
    case "CreateShellType":
    case "CreateStatistics":
    case "CreateTable":
    case "CreateTemporaryTable":
    case "CreateTextSearchConfiguration":
    case "CreateTextSearchDictionary":
    case "CreateTextSearchParser":
    case "CreateTextSearchTemplate":
    case "CreateTransform":
    case "CreateTrigger":
    case "CreateUserMapping":
    // A plain view's query does not run, and PostgreSQL undoes the settings of a materialized one.
    case "CreateView":
    case "Deallocate":
    case "DeallocateAll":
    case "DropAccessMethod":
    case "DropCast":
    case "DropCollation":
    case "DropConversion":
    case "DropDomain":
    case "DropEventTrigger":
    case "DropExtension":
    case "DropForeignDataWrapper":
    case "DropForeignTable":
    case "DropFunction":
    case "DropLanguage":
    case "DropOperator":
    case "DropOperatorClass":
    case "DropOperatorFamily":
    case "DropOwned":
    case "DropPolicy":
    case "DropPublication":
    case "DropRole":
    case "DropRule":
    case "DropSchema":
    case "DropSequence":
    case "DropServer":
    case "DropStatistics":
    // PostgreSQL runs it only after `SET (slot_name = NONE)`, which replay checks.
    case "DropSubscription":
    case "DropTable":
    case "DropTextSearch":
    case "DropTransform":
    case "DropTrigger":
    case "DropType":
    case "DropUserMapping":
    case "DropView":
    case "Execute":
    case "Fetch":
    case "GrantPrivileges":
    case "GrantRole":
    case "LockTable":
    case "Notify":
    case "ReassignOwned":
    case "RefreshMaterializedView":
    case "Release":
    case "RevokePrivileges":
    case "RevokeRole":
    case "Savepoint":
    case "SequencePositionCopy":
    case "SetConstraints":
    case "ShowAllSettings":
    case "ShowSetting":
    case "Truncate":
      return undefined;
    default:
      // A new tag fails the type check here, and is refused until it is classified.
      return `${(statement satisfies never as Statement)._tag} is not classified`;
  }
};
