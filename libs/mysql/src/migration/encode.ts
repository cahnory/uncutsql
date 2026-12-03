import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { TableIdentity } from "@uncutsql/core";

import { familyGrammar as grammar } from "../grammar.ts";
import type { AlterAction, MigrationPlan, PlannedStatement } from "./plan.ts";
import { mysqlLoweringRules, mysqlScriptHeader } from "./profile.ts";
import type { LoweringRules } from "./profile.ts";

/*
 * The script of ADR 0010 Decision 3: a fixed first comment line, `-- WARNING:` lines, then one
 * statement per line. Every name, type, expression and option is written by the dialect's own
 * codecs, so names are bare or in backticks, and the script never holds transaction control,
 * `SET`, `USE`, `LOCK`, `DELIMITER`, version comments or hints.
 */

/** The first line of every nonempty MySQL script; a lowering profile gives its own. */
export const scriptHeader = mysqlScriptHeader;

const name = (value: string) => grammar.identifier.encode(value);

/** `[database.]name`. */
const relation = (identity: TableIdentity) =>
  Effect.gen(function* () {
    const table = yield* name(identity.name);
    return identity.schema === undefined ? table : `${yield* name(identity.schema)}.${table}`;
  });

/** The AST name of a relation. */
const tableName = (identity: TableIdentity) =>
  identity.schema === undefined
    ? { name: identity.name }
    : { database: identity.schema, name: identity.name };

/** `CHARACTER SET = x COLLATE = y`. */
const charsetPair = (charset: string, collation: string) =>
  Effect.gen(function* () {
    const options = grammar.tableOptions;
    return `${yield* options.CharacterSet.encode({ _tag: "CharacterSet", charset })} ${yield* options.Collate.encode({ _tag: "Collate", collation })}`;
  });

const fail = (message: string) => Effect.fail(new EncodeError({ message }));

/** The text of one `ALTER TABLE` action. */
const encodeAction = (
  rules: LoweringRules,
  action: AlterAction,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (action._tag) {
      case "DropForeignKey":
        return `DROP FOREIGN KEY ${yield* name(action.name)}`;
      case "DropCheck":
        return rules.dropCheck === "dropConstraint"
          ? `DROP CONSTRAINT ${yield* name(action.name)}`
          : `DROP CHECK ${yield* name(action.name)}`;
      case "DropIndex":
        return `DROP INDEX ${yield* name(action.name)}`;
      case "DropPrimaryKey":
        return "DROP PRIMARY KEY";
      case "DropColumn":
        return `DROP COLUMN ${yield* name(action.column)}`;
      case "RenameColumn":
        return `RENAME COLUMN ${yield* name(action.name)} TO ${yield* name(action.target)}`;
      case "RenameIndex":
        return `RENAME INDEX ${yield* name(action.name)} TO ${yield* name(action.target)}`;
      case "AddColumn":
      case "ModifyColumn":
      case "ChangeColumn": {
        const position =
          action.position === undefined
            ? ""
            : "first" in action.position
              ? " FIRST"
              : ` AFTER ${yield* name(action.position.after)}`;
        const verb =
          action._tag === "ChangeColumn"
            ? `CHANGE COLUMN ${yield* name(action.name)}`
            : action._tag === "AddColumn"
              ? "ADD COLUMN"
              : "MODIFY COLUMN";
        return `${verb} ${yield* grammar.columnDefinition.encode(action.column)}${position}`;
      }
      case "SetDefault":
        if (action.value._tag !== "Default") {
          return yield* fail(`SetDefault on column ${action.column} needs a DEFAULT attribute`);
        }
        return `ALTER COLUMN ${yield* name(action.column)} SET ${yield* grammar.columnAttribute.encode(action.value)}`;
      case "DropDefault":
        return `ALTER COLUMN ${yield* name(action.column)} DROP DEFAULT`;
      case "AddPrimaryKey":
        return `ADD ${yield* grammar.tableElement.encode({ _tag: "PrimaryKey", keyParts: action.keyParts })}`;
      case "AddIndex":
        return `ADD ${yield* grammar.tableElement.encode(action.element)}`;
      case "AddCheck":
      case "AddForeignKey":
        if (action.element.constraint === undefined) {
          return yield* fail(`${action._tag} needs a constraint name`);
        }
        return `ADD ${yield* grammar.tableElement.encode(action.element)}`;
      case "DefaultCharset":
        return `DEFAULT ${yield* charsetPair(action.charset, action.collation)}`;
    }
  });

const encodeStatement = (
  rules: LoweringRules,
  statement: PlannedStatement,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (statement._tag) {
      case "Guard": {
        const check = yield* grammar.tableElement.encode({
          _tag: "Check",
          constraint: statement.name,
          expression:
            statement.column === undefined
              ? { _tag: "BooleanLiteral", value: false }
              : {
                  _tag: "IsExpression",
                  expression: { _tag: "ColumnReference", column: statement.column },
                  negated: false,
                  test: "NULL",
                },
        });
        return `ALTER TABLE ${yield* relation(statement.table)} ADD ${check}`;
      }
      case "CreateDatabase":
        return yield* grammar.createDatabase.encode({
          ...statement.definition,
          ifNotExists: false,
        });
      case "AlterDatabase":
        return yield* grammar.alterDatabase.encode({
          _tag: "AlterDatabase",
          keyword: "DATABASE",
          name: statement.name,
          options: [
            { _tag: "CharacterSet", charset: statement.charset },
            { _tag: "Collate", collation: statement.collation },
          ],
        });
      case "DropDatabase":
        return yield* grammar.dropDatabase.encode({
          _tag: "DropDatabase",
          keyword: "DATABASE",
          name: statement.name,
        });
      case "DropViews":
        return yield* grammar.dropView.encode({
          _tag: "DropView",
          views: statement.views.map(tableName),
        });
      case "DropTables":
        return yield* grammar.dropTable.encode({
          _tag: "DropTable",
          tables: statement.tables.map(tableName),
        });
      case "RenameTables":
        // The target keeps the source's database: an unqualified target would move the table.
        return yield* grammar.renameTable.encode({
          _tag: "RenameTable",
          renames: statement.pairs.map(([table, target]) => ({
            from: tableName(table),
            to: tableName({ ...table, name: target }),
          })),
        });
      case "CreateTable": {
        // The elements on one line: `format` lays the same codecs out one element per line.
        const definition = statement.definition;
        if (!definition.elements.length) {
          return yield* fail(`CREATE TABLE ${definition.name} has no element`);
        }
        const target = yield* relation(
          definition.database === undefined
            ? { name: definition.name }
            : { name: definition.name, schema: definition.database },
        );
        const elements = yield* Effect.forEach(definition.elements, grammar.tableElement.encode);
        const options = yield* Effect.forEach(definition.options, grammar.tableOption.encode);
        return `CREATE TABLE ${target} (${elements.join(", ")})${options.map((option) => ` ${option}`).join("")}`;
      }
      case "AlterTable": {
        if (!statement.actions.length) {
          return yield* fail(`ALTER TABLE ${statement.table.name} has no action`);
        }
        const actions = yield* Effect.forEach(statement.actions, (action) =>
          encodeAction(rules, action),
        );
        return `ALTER TABLE ${yield* relation(statement.table)} ${actions.join(", ")}`;
      }
      case "CreateView":
        return yield* grammar.createView.encode(statement.definition);
    }
  });

/**
 * Writes a plan as a script: `""` for an empty plan, otherwise the fixed first comment line, its
 * `-- WARNING:` lines, then one statement per line, each ending with `;`.
 */
export const encodeMigration = (plan: MigrationPlan): Effect.Effect<string, EncodeError> =>
  encodeMigrationOf(mysqlLoweringRules, plan);

/** `encodeMigration` under a lowering profile, which gives the first line. */
export const encodeMigrationOf = (
  rules: LoweringRules,
  plan: MigrationPlan,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!plan.statements.length) {
      return "";
    }
    const statements = yield* Effect.forEach(plan.statements, (statement) =>
      encodeStatement(rules, statement),
    );
    const multiline = statements.find((statement) => /[\r\n]/.test(statement));
    if (multiline !== undefined) {
      return yield* fail(`A migration statement spans several lines: ${multiline}`);
    }
    const warnings = plan.warnings.map(
      (warning) => `-- WARNING: ${warning.message.replace(/[\r\n]+/g, " ")}`,
    );
    return [
      rules.scriptHeader,
      ...warnings,
      ...statements.map((statement) => `${statement};`),
    ].join("\n");
  });
