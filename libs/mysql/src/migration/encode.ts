import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { fillLine, fillPoint } from "@uncutsql/core";
import type { TableIdentity } from "@uncutsql/core";

import { familyGrammar as grammar } from "../grammar.ts";
import { guardCheck } from "../model/drop-guard.ts";
import type { AlterAction, MigrationPlan, PlannedStatement } from "./plan.ts";
import { mysqlLoweringRules } from "./profile.ts";
import type { LoweringRules } from "./profile.ts";

/*
 * The script of ADR 0010 Decision 3: a fixed first comment line, `-- WARNING:` lines, then one
 * statement per line. Every name, type, expression and option is written by the dialect's own
 * codecs, so names are bare or in backticks, and the script never holds transaction control,
 * `SET`, `USE`, `LOCK`, `DELIMITER`, version comments or hints.
 */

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

const fail = (message: string) => Effect.fail(new EncodeError({ message }));

/** The text of one `ALTER TABLE` action. */
const encodeAction = (
  rules: LoweringRules,
  action: AlterAction,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (action._tag) {
      case "DropCheck":
        return rules.dropCheck === "dropConstraint"
          ? `DROP CONSTRAINT ${yield* name(action.name)}`
          : yield* grammar.alterTableAction.encode({ _tag: "DropCheck", name: action.name });
      // Every other action is written as schema files read it.
      case "DropForeignKey":
      case "DropIndex":
        return yield* grammar.alterTableAction.encode({ _tag: action._tag, name: action.name });
      case "DropPrimaryKey":
      case "RenameIndex":
      case "DropColumn":
      case "AddColumn":
      case "ModifyColumn":
      case "ChangeColumn":
      case "DropDefault":
      case "DefaultCharset":
      case "AddPrimaryKey":
      case "AddIndex":
        return yield* grammar.alterTableAction.encode(action);
      case "RenameColumn":
        return yield* grammar.alterTableAction.encode({ ...action, _tag: "RenameColumn" });
      case "SetDefault":
        if (action.value._tag !== "Default") {
          return yield* fail(`SetDefault on column ${action.column} needs a DEFAULT attribute`);
        }
        return yield* grammar.alterTableAction.encode({ ...action, value: action.value });
      case "AddCheck":
      case "AddForeignKey":
        if (action.element.constraint === undefined) {
          return yield* fail(`${action._tag} needs a constraint name`);
        }
        return yield* grammar.alterTableAction.encode(action);
    }
  });

const encodeStatement = (
  rules: LoweringRules,
  statement: PlannedStatement,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (statement._tag) {
      case "Guard": {
        const check = yield* grammar.tableElement.encode(
          statement.predicate === undefined
            ? guardCheck(statement.name, statement.column)
            : { _tag: "Check", constraint: statement.name, expression: statement.predicate },
        );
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
      case "Update":
        return yield* grammar.dataStatements.update.encode(statement.definition);
      case "Insert": {
        // One line per statement: only a string or a quoted name can hold a line break, and a
        // name with one is already refused in its `CREATE TABLE`.
        const insert = yield* grammar.dataStatements.insert.encode(statement.definition);
        return insert.replaceAll("\n", "\\n").replaceAll("\r", "\\r");
      }
    }
  });

/**
 * Writes a plan as a script: the fixed first comment line, its `-- WARNING:` lines, then one
 * statement per line, each ending with `;`. A plan with phases is laid out in `-- Expand`, the fill
 * slot, unless the fill is generated, and `-- Contract`. An empty plan without phases is the first line alone, the empty draft of a
 * data-only migration (ADR 0045 Decision 2); `""` under a profile without data statements.
 */
export const encodeMigration = (plan: MigrationPlan): Effect.Effect<string, EncodeError> =>
  encodeMigrationOf(mysqlLoweringRules, plan);

/** `encodeMigration` under a lowering profile, which gives the first line. */
export const encodeMigrationOf = (
  rules: LoweringRules,
  plan: MigrationPlan,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const { phases } = plan;
    if (!plan.statements.length && phases === undefined) {
      return rules.dataStatements ? rules.scriptHeader : "";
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
    const body = statements.map((statement) => `${statement};`);
    if (phases !== undefined) {
      body.splice(
        phases.contract,
        0,
        ...(phases.generated
          ? []
          : [
              fillPoint,
              ...(phases.recreated ?? []).map((subject) =>
                fillLine(subject, "is re-created empty"),
              ),
              ...phases.subjects.map((subject) => fillLine(subject, "still holds the old values")),
            ]),
        "-- Contract",
      );
      body.unshift("-- Expand");
    }
    return [rules.scriptHeader, ...warnings, ...body].join("\n");
  });
