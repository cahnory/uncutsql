import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import type { TableIdentity } from "@uncutsql/core";

import { grammar } from "../grammar.ts";
import { defaultNamespace } from "../model/identity.ts";
import type { AlterAction, MigrationPlan, PlannedStatement } from "./plan.ts";

/*
 * The script of ADR 0014 Decision 3: `-- WARNING:` lines, then one transaction with one statement
 * per line. The migration-only statements are written here from the grammar's name, string,
 * type-name and expression codecs; they are not grammar rules. The script never writes SET,
 * RESET, PRAGMA, ATTACH, DETACH, USE, INSTALL, LOAD, COPY, EXPORT, IMPORT, CHECKPOINT or CALL,
 * nor block comments, `e'…'` strings or dollar quotes.
 */

const { columnId } = grammar.lexical;

/** A name, bare or `"…"`. */
const name = (value: string) => columnId.encode(value);

/** `schema.name`, every relation schema-qualified. */
const qualified = (identity: TableIdentity) =>
  Effect.gen(function* () {
    return `${yield* name(identity.schema ?? defaultNamespace)}.${yield* name(identity.name)}`;
  });

const names = (values: readonly string[]) =>
  Effect.map(Effect.forEach(values, name), (items) => items.join(", "));

/** A rebuild copy, always quoted as the driver's allowlist expects (Decision 3). */
const copyName = (copy: string) => `"${copy.replaceAll('"', '""')}"`;

/** `'…'` with `''`, written by the string codec of the expression grammar. */
const literal = (value: string) => grammar.expression.encode({ _tag: "StringLiteral", value });

/** The text after `ALTER TABLE s.t` of one action. */
const encodeAction = (action: AlterAction): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (action._tag) {
      case "AddColumn":
        return `ADD COLUMN ${yield* grammar.columnDefinition.encode(action.column)}`;
      case "AddPrimaryKey":
        return `ADD PRIMARY KEY (${yield* names(action.columns)})`;
      case "AddUnique":
        return `ADD UNIQUE (${yield* names(action.columns)})`;
      case "DropColumn":
        return `DROP COLUMN ${yield* name(action.column)}`;
      case "RenameColumn":
        return `RENAME COLUMN ${yield* name(action.column)} TO ${yield* name(action.target)}`;
      case "DropDefault":
        return `ALTER COLUMN ${yield* name(action.column)} DROP DEFAULT`;
      case "SetNotNull":
        return `ALTER COLUMN ${yield* name(action.column)} SET NOT NULL`;
      case "DropNotNull":
        return `ALTER COLUMN ${yield* name(action.column)} DROP NOT NULL`;
      case "SetDataType":
        return `ALTER COLUMN ${yield* name(action.column)} SET DATA TYPE ${yield* grammar.typeName.encode(action.type)}`;
      case "SetDefault":
        return `ALTER COLUMN ${yield* name(action.column)} SET DEFAULT ${yield* grammar.expression.encode(action.value)}`;
    }
  });

const encodeStatement = (statement: PlannedStatement): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (statement._tag) {
      case "Guard": {
        const where =
          statement.column === undefined
            ? ""
            : ` WHERE ${yield* name(statement.column)} IS NOT NULL`;
        return `SELECT error(${yield* literal(statement.message)}) FROM ${yield* qualified(statement.table)}${where} LIMIT 1`;
      }
      case "CreateSchema":
        return yield* grammar.createSchema.encode({ ...statement.definition, ifNotExists: false });
      case "DropSchema":
        return `DROP SCHEMA ${yield* name(statement.name)}`;
      case "DropView":
        return `DROP VIEW ${yield* qualified(statement.view)}`;
      case "DropIndex":
        return `DROP INDEX ${yield* qualified({ name: statement.name, schema: statement.schema })}`;
      case "CopyOut":
        return `CREATE TEMPORARY TABLE ${copyName(statement.copy)} AS SELECT ${yield* names(statement.columns)} FROM ${yield* qualified(statement.table)}`;
      case "DropTable":
        return `DROP TABLE ${yield* qualified(statement.table)}`;
      case "RenameTable":
        return `ALTER TABLE ${yield* qualified(statement.table)} RENAME TO ${yield* name(statement.target)}`;
      case "AlterTable":
        return `ALTER TABLE ${yield* qualified(statement.table)} ${yield* encodeAction(statement.action)}`;
      case "CreateTable":
        return yield* grammar.createTable.encode({ ...statement.definition, ifNotExists: false });
      case "CopyIn": {
        const values = yield* Effect.forEach(statement.values, (value) =>
          grammar.expression.encode(value),
        );
        return `INSERT INTO ${yield* qualified(statement.table)} (${yield* names(statement.columns)}) SELECT ${values.join(", ")} FROM temp.${copyName(statement.copy)}`;
      }
      case "DropCopy":
        return `DROP TABLE temp.${copyName(statement.copy)}`;
      case "CreateIndex":
        return yield* grammar.createIndex.encode(statement.definition);
      case "CreateView":
        return yield* grammar.createView.encode(statement.definition);
    }
  });

/**
 * Writes a plan as a script: `""` for an empty plan, otherwise its `-- WARNING:` lines, `BEGIN;`,
 * one statement per line ending with `;`, and `COMMIT;`.
 */
export const encodeMigration = (plan: MigrationPlan): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!plan.statements.length) {
      return "";
    }
    const statements = yield* Effect.forEach(plan.statements, encodeStatement);
    const warnings = plan.warnings.map(
      (warning) => `-- WARNING: ${warning.message.replace(/[\r\n]+/g, " ")}`,
    );
    return [
      ...warnings,
      "BEGIN;",
      ...statements.map((statement) => `${statement};`),
      "COMMIT;",
    ].join("\n");
  });
