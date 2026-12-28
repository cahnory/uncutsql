// The command tag PostgreSQL gives a statement (`CreateCommandTag`), for the messages that name
// one: `CALL is not yet supported in unquoted SQL function body`.
import type { Statement } from "../codecs/schema.ts";

const words = (name: string): readonly string[] => name.match(/[A-Z][a-z]*/g) ?? [name];

/** The objects of `CREATE`, `ALTER` and `DROP` whose name has several words. */
const objects = [
  "ACCESS METHOD",
  "EVENT TRIGGER",
  "FOREIGN DATA WRAPPER",
  "FOREIGN TABLE",
  "LARGE OBJECT",
  "MATERIALIZED VIEW",
  "OPERATOR CLASS",
  "OPERATOR FAMILY",
  "USER MAPPING",
];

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
    case "AlterGroupMembers":
      return "ALTER ROLE";
    case "AlterTableMoveAll":
      return "ALTER TABLE";
    case "AlterIndexMoveAll":
      return "ALTER INDEX";
    case "AlterTextSearchDictionary":
      return "ALTER TEXT SEARCH DICTIONARY";
    case "AlterTextSearchMapping":
      return "ALTER TEXT SEARCH CONFIGURATION";
    case "AlterTextSearchOwner":
    case "AlterTextSearchRename":
    case "AlterTextSearchSetSchema":
      return `ALTER TEXT SEARCH ${statement.kind.toUpperCase()}`;
    case "DropTextSearch":
      return `DROP TEXT SEARCH ${statement.kind.toUpperCase()}`;
    case "CreateTextSearchConfiguration":
    case "CreateTextSearchDictionary":
    case "CreateTextSearchParser":
    case "CreateTextSearchTemplate":
      return upper(words(statement._tag));
    // PostgreSQL names the direction in its refusal of a read-only transaction.
    case "CopyFrom":
      return "COPY FROM";
    case "CopyTo":
      return "COPY";
    case "Execute":
      return "EXECUTE";
    case "Deallocate":
      return "DEALLOCATE";
    case "DeallocateAll":
      return "DEALLOCATE ALL";
    case "Discard":
      return `DISCARD ${statement.target}`;
    case "DeclareCursor":
      return "DECLARE CURSOR";
    case "Fetch":
      return statement.move === true ? "MOVE" : "FETCH";
    case "CloseCursor":
      return "CLOSE CURSOR";
    case "CloseAllCursors":
      return "CLOSE CURSOR ALL";
    case "ReassignOwned":
      return "REASSIGN OWNED";
    case "DropOwned":
      return "DROP OWNED";
    case "SetRole":
    case "SetSessionAuthorization":
    case "SetSetting":
      return "SET";
    case "ResetAllSettings":
    case "ResetRole":
    case "ResetSessionAuthorization":
    case "ResetSetting":
      return "RESET";
    case "ShowAllSettings":
    case "ShowSetting":
      return "SHOW";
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
    default: {
      const all = upper([verb, object, ...rest].filter((word) => word !== ""));
      if (!["Alter", "Create", "Drop"].includes(verb)) {
        return all;
      }
      const named = objects.find((name) => all.startsWith(`${verb.toUpperCase()} ${name}`));
      return named === undefined ? upper([verb, object]) : `${verb.toUpperCase()} ${named}`;
    }
  }
};
