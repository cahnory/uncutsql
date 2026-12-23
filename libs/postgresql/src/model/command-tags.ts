// The command tag PostgreSQL gives a statement (`CreateCommandTag`), for the messages that name
// one: `CALL is not yet supported in unquoted SQL function body`.
import type { Statement } from "../codecs/schema.ts";

const words = (name: string): readonly string[] => name.match(/[A-Z][a-z]*/g) ?? [name];

/**
 * The command tag of a statement of the dialect. The tags of statements that PostgreSQL does not
 * have (`DECLARE EXTERNAL …`) are their own words.
 */
export const commandTag = (statement: Statement): string => {
  const [verb = "", object = "", ...rest] = words(statement._tag);
  const upper = (items: readonly string[]) => items.join(" ").toUpperCase();
  switch (statement._tag) {
    case "CommentOn":
      return "COMMENT";
    case "AlterDefaultPrivileges":
      return "ALTER DEFAULT PRIVILEGES";
    case "AlterLargeObject":
      return "ALTER LARGE OBJECT";
    case "ReassignOwned":
      return "REASSIGN OWNED";
    case "DropOwned":
      return "DROP OWNED";
    case "SetRole":
    case "SetSessionAuthorization":
      return "SET";
    case "ResetRole":
    case "ResetSessionAuthorization":
      return "RESET";
    case "GrantPrivileges":
      return "GRANT";
    case "RevokePrivileges":
      return "REVOKE";
    case "CreateBaseType":
    case "CreateCompositeType":
    case "CreateEnumType":
    case "CreateRangeType":
    case "CreateShellType":
      return "CREATE TYPE";
    case "CreateCollationFrom":
      return "CREATE COLLATION";
    case "CreateAggregate":
      return "CREATE AGGREGATE";
    case "AlterEventTriggerOwner":
    case "AlterEventTriggerRename":
    case "AlterEventTriggerState":
      return "ALTER EVENT TRIGGER";
    case "CreateEventTrigger":
      return "CREATE EVENT TRIGGER";
    case "DropEventTrigger":
      return "DROP EVENT TRIGGER";
    case "CreateFunction":
      return statement.kind === "procedure" ? "CREATE PROCEDURE" : "CREATE FUNCTION";
    case "CreateTableAs":
      return "CREATE TABLE AS";
    case "CreateTemporaryTable":
      return "CREATE TABLE";
    case "CreateView":
      return statement.materialized === true ? "CREATE MATERIALIZED VIEW" : "CREATE VIEW";
    case "DropView":
      return statement.materialized === true ? "DROP MATERIALIZED VIEW" : "DROP VIEW";
    case "LockTable":
      return "LOCK TABLE";
    case "RefreshMaterializedView":
      return "REFRESH MATERIALIZED VIEW";
    case "Truncate":
      return "TRUNCATE TABLE";
    default:
      return ["Alter", "Create", "Drop"].includes(verb)
        ? upper([verb, object])
        : upper([verb, object, ...rest].filter((word) => word !== ""));
  }
};
