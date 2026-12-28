// The role a statement runs as (ADR 0074 Decision 3.2, planner decisions H1, H2 and H4). It
// depends only on the role switches and transaction statements before it in its document,
// so it is read from the statements: the words for the running role are replaced by the name they
// denote at every position where a statement names a role, before `CREATE SCHEMA` elements are
// expanded. Expressions, and the names PostgreSQL reads as plain names (`COMMENT ON ROLE`,
// `CREATE DATABASE … OWNER`, a role to drop or rename), are left as written.
import { isOwnerWord } from "../codecs/alter-table.ts";
import type { CreateSchema, SchemaElement } from "../codecs/create-schema.ts";
import type { Grantee } from "../codecs/grant.ts";
import type { RoleOption } from "../codecs/role.ts";
import type { Statement } from "../codecs/schema.ts";
import { withRunningRoles } from "../documents.ts";
import type { RunningRole } from "../documents.ts";
import { layeredStates } from "./session-settings.ts";
import type { LayerChange } from "./session-settings.ts";
import { settingEffects } from "./setting-changes.ts";
import type { RoleSwitch } from "./setting-changes.ts";
import { transactionsOf } from "./transactions.ts";

const isRoleWord = (role: string): boolean => role === "USER" || isOwnerWord(role);

/** The name `role` denotes: the word `CURRENT_USER` stays the migration role. */
const named = (role: string, running: RunningRole): string => {
  if (!isRoleWord(role)) {
    return role;
  }
  const denoted = role === "SESSION_USER" ? running.session : running.current;
  return denoted ?? (running.current === undefined ? role : "CURRENT_USER");
};

/** The role the elements of `CREATE SCHEMA … AUTHORIZATION r` run as: `r`. */
export const elementRole = (
  statement: Statement,
  running: RunningRole | undefined,
): RunningRole | undefined => {
  if (statement._tag !== "CreateSchema" || statement.authorization === undefined) {
    return running;
  }
  const { authorization } = statement;
  const session = running?.session === undefined ? {} : { session: running.session };
  return isRoleWord(authorization) ? session : { ...session, current: authorization };
};

/** `statement` with its role words named, for a statement that runs as `running`. */
const withNames = (statement: Statement, running: RunningRole): Statement => {
  const name = (role: string) => named(role, running);
  const names = (roles: readonly string[]) => roles.map(name);
  const grantees = (list: readonly Grantee[]) =>
    list.map((grantee) =>
      grantee._tag === "Role" ? { ...grantee, role: name(grantee.role) } : grantee,
    );
  const grantedBy = (role: string | undefined) =>
    role === undefined ? {} : { grantedBy: name(role) };
  const options = (list: readonly RoleOption[]) =>
    list.map((option) => ("roles" in option ? { ...option, roles: names(option.roles) } : option));
  switch (statement._tag) {
    case "AlterTable":
    case "AlterMaterializedView":
      return {
        ...statement,
        actions: statement.actions.map((action) =>
          action._tag === "OwnerTo" ? { ...action, role: name(action.role) } : action,
        ),
      } as Statement;
    case "AlterView":
      return statement.action._tag === "OwnerTo"
        ? { ...statement, action: { ...statement.action, role: name(statement.action.role) } }
        : statement;
    case "AlterTableMoveAll":
    case "AlterIndexMoveAll":
    case "AlterMaterializedViewMoveAll":
      return statement.owners === undefined
        ? statement
        : { ...statement, owners: names(statement.owners) };
    case "AlterSequenceOwner":
    case "AlterSchemaOwner":
    case "AlterFunctionOwner":
    case "AlterTypeOwner":
    case "AlterDomainOwner":
    case "AlterCollationOwner":
    case "AlterLargeObject":
    case "AlterEventTriggerOwner":
    case "AlterStatisticsOwner":
    case "AlterOperatorOwner":
    case "AlterOperatorClassOwner":
    case "AlterOperatorFamilyOwner":
    case "AlterConversionOwner":
    case "AlterLanguageOwner":
    case "AlterTextSearchOwner":
    case "AlterForeignDataWrapperOwner":
    case "AlterServerOwner":
    case "AlterPublicationOwner":
    case "AlterSubscriptionOwner":
      return { ...statement, role: name(statement.role) };
    case "AlterDatabaseOwner":
    case "AlterTablespaceOwner":
      return { ...statement, owner: name(statement.owner) };
    case "CreateTablespace":
      return statement.owner === undefined
        ? statement
        : { ...statement, owner: name(statement.owner) };
    case "CreateSchema":
      return withSchemaNames(statement, running);
    case "CreatePolicy":
    case "AlterPolicyChange":
      return statement.roles === undefined
        ? statement
        : { ...statement, roles: grantees(statement.roles) };
    case "CreateUserMapping":
    case "AlterUserMapping":
    case "DropUserMapping":
      return { ...statement, role: name(statement.role) };
    case "GrantPrivileges":
    case "RevokePrivileges":
      return {
        ...statement,
        ...grantedBy(statement.grantedBy),
        grantees: grantees(statement.grantees),
      };
    case "AlterDefaultPrivileges": {
      const clauses = statement.clauses.map((clause) =>
        clause._tag === "ForRoles" ? { ...clause, roles: names(clause.roles) } : clause,
      );
      // Without `FOR ROLE`, the statement is for the current role.
      return {
        ...statement,
        action: { ...statement.action, grantees: grantees(statement.action.grantees) },
        clauses:
          running.current === undefined || clauses.some((clause) => clause._tag === "ForRoles")
            ? clauses
            : [{ _tag: "ForRoles", roles: [running.current] }, ...clauses],
      };
    }
    case "CreateRole":
      return { ...statement, options: options(statement.options) };
    case "AlterRole":
      return { ...statement, role: name(statement.role) };
    case "AlterRoleSetting":
      return statement.role === undefined
        ? statement
        : { ...statement, role: name(statement.role) };
    case "AlterGroupMembers":
      return { ...statement, group: name(statement.group), roles: names(statement.roles) };
    case "GrantRole":
    case "RevokeRole":
      return {
        ...statement,
        ...grantedBy(statement.grantedBy),
        grantees: names(statement.grantees),
      };
    case "ReassignOwned":
      return { ...statement, roles: names(statement.roles), target: name(statement.target) };
    case "DropOwned":
      return { ...statement, roles: names(statement.roles) };
    default:
      return statement;
  }
};

/**
 * `AUTHORIZATION` and the elements, which run as its role. A word of an unnamed schema that
 * denotes the migration role stays as written, for the refusal to quote it (H4).
 */
const withSchemaNames = (statement: CreateSchema, running: RunningRole): CreateSchema => {
  const { authorization } = statement;
  const written =
    authorization === undefined ||
    (statement.name === undefined && named(authorization, running) === "CURRENT_USER")
      ? authorization
      : named(authorization, running);
  const head: CreateSchema = {
    ...statement,
    ...(written === undefined ? {} : { authorization: written }),
  };
  const inner = elementRole(head, running) ?? {};
  return head.elements === undefined
    ? head
    : {
        ...head,
        elements: head.elements.map(
          (element) => withNames(element as Statement, inner) as SchemaElement,
        ),
      };
};

/** A statement whose role is not the migration role without any switch. */
const changesRole = (statement: Statement): boolean =>
  settingEffects(statement).roles.length > 0 ||
  (statement._tag === "CreateSchema" &&
    statement.elements !== undefined &&
    statement.authorization !== undefined &&
    !isRoleWord(statement.authorization));

/** The session user and the role (H2); an absent one is the migration role and no role. */
interface Settings {
  readonly role?: string;
  readonly session?: string;
}

/** What a role switch sets, from `settings`. */
const switched = (statement: RoleSwitch, settings: Settings): Settings => {
  switch (statement._tag) {
    case "SetRole":
      return {
        ...(settings.session === undefined ? {} : { session: settings.session }),
        ...(statement.role === undefined ? {} : { role: statement.role }),
      };
    case "ResetRole":
      return settings.session === undefined ? {} : { session: settings.session };
    case "SetSessionAuthorization":
      // Setting the session user clears the role.
      return statement.role === undefined ? {} : { session: statement.role };
    case "ResetSessionAuthorization":
      return {};
  }
};

const layerChanges = (statement: Statement): readonly LayerChange<Settings>[] =>
  settingEffects(statement).roles.map((role) => ({
    apply: (settings) => switched(role, settings),
    local: "scope" in role && role.scope === "LOCAL",
  }));

/**
 * `statements` with their role words named after the switches of their document, the role each
 * one runs as kept beside them (`runningRole`). The same array when nothing switches the role.
 */
export const applyRoleSwitches = (statements: readonly Statement[]): readonly Statement[] => {
  if (!statements.some(changesRole)) {
    return statements;
  }
  const seen = layeredStates<Settings>(statements, transactionsOf(statements), {}, layerChanges);
  const roles: (RunningRole | undefined)[] = [];
  const rewritten = statements.map((statement, index) => {
    const { role, session } = seen[index]!;
    const current = role ?? session;
    const running: RunningRole | undefined =
      current === undefined
        ? undefined
        : { current, ...(session === undefined ? {} : { session }) };
    roles.push(running);
    return withNames(statement, running ?? {});
  });
  return withRunningRoles(statements, rewritten, roles);
};

/** Whether the objects `statement` creates get the current role: it names no owner itself (H3). */
export const createsForCurrentRole = (statement: Statement): boolean =>
  statement._tag.startsWith("Create") &&
  !(statement._tag === "CreateSchema" && statement.authorization !== undefined) &&
  !(statement._tag === "CreateTablespace" && statement.owner !== undefined) &&
  !(
    statement._tag === "CreateDatabase" &&
    statement.options.some((option) => option.name === "OWNER" && option.value.kind !== "default")
  );
