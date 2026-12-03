import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import type { TableIdentity } from "@uncutsql/core";

import type { AlterTableAction } from "../codecs/alter-table.ts";
import { grammar } from "../grammar.ts";
import { defaultNamespace } from "../model/identity.ts";
import type { MigrationPlan, PlannedStatement } from "./plan.ts";

/*
 * The script of ADR 0014 Decision 3: `-- WARNING:` lines, then one transaction with one statement
 * per line. `BEGIN`, `COMMIT`, `ALTER TABLE` and the `DROP` statements are written by the grammar,
 * the other migration-only statements here from the grammar's name, string,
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

/** `DROP … schema.name`, written by the grammar. */
const drop = (tag: "DropIndex" | "DropTable" | "DropView", identity: TableIdentity) =>
  grammar.statement.encode({
    _tag: tag,
    name: identity.name,
    schema: identity.schema ?? defaultNamespace,
  });

/** A rebuild copy, always quoted as the driver's allowlist expects (Decision 3). */
const copyName = (copy: string) => `"${copy.replaceAll('"', '""')}"`;

/** `'…'` with `''`, written by the string codec of the expression grammar. */
const literal = (value: string) => grammar.expression.encode({ _tag: "StringLiteral", value });

/** `ALTER TABLE schema.name action`, written by the grammar. */
const alter = (identity: TableIdentity, action: AlterTableAction) =>
  grammar.statement.encode({
    _tag: "AlterTable",
    action,
    name: identity.name,
    schema: identity.schema ?? defaultNamespace,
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
        return yield* grammar.statement.encode({ _tag: "DropSchema", name: statement.name });
      case "DropView":
        return yield* drop("DropView", statement.view);
      case "DropIndex":
        return yield* drop("DropIndex", { name: statement.name, schema: statement.schema });
      case "CopyOut":
        return `CREATE TEMPORARY TABLE ${copyName(statement.copy)} AS SELECT ${yield* names(statement.columns)} FROM ${yield* qualified(statement.table)}`;
      case "DropTable":
        return yield* drop("DropTable", statement.table);
      case "RenameTable":
        return yield* alter(statement.table, { _tag: "RenameTo", target: statement.target });
      case "AlterTable":
        return yield* alter(statement.table, statement.action);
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
    const begin = yield* grammar.statement.encode({ _tag: "Begin" });
    const commit = yield* grammar.statement.encode({ _tag: "Commit" });
    const lines = [begin, ...statements, commit].map((statement) => `${statement};`);
    return [...warnings, ...lines].join("\n");
  });
