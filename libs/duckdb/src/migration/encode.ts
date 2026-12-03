import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import type { TableIdentity } from "@uncutsql/core";

import type { AlterTableAction } from "../codecs/alter-table.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { grammar } from "../grammar.ts";
import { defaultNamespace } from "../model/identity.ts";
import type { MigrationPlan, PlannedStatement } from "./plan.ts";

/*
 * The script of ADR 0014 Decision 3: `-- WARNING:` lines, then one transaction with one statement
 * per line, every statement written by the grammar. The script never writes SET,
 * RESET, PRAGMA, ATTACH, DETACH, USE, INSTALL, LOAD, COPY, EXPORT, IMPORT, CHECKPOINT or CALL,
 * nor block comments, `e'…'` strings or dollar quotes.
 */

/** Every relation is schema-qualified. */
const relation = (identity: TableIdentity) => ({
  name: identity.name,
  schema: identity.schema ?? defaultNamespace,
});

/** A rebuild copy in `temp`, which the grammar writes quoted (Decision 3). */
const copyRelation = (copy: string) => ({ name: copy, schema: "temp" });

const reference = (column: string): Expression => ({ _tag: "ColumnReference", path: [column] });

/** `DROP … schema.name`, written by the grammar. */
const drop = (tag: "DropIndex" | "DropTable" | "DropView", identity: TableIdentity) =>
  grammar.statement.encode({
    _tag: tag,
    name: identity.name,
    schema: identity.schema ?? defaultNamespace,
  });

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
      case "Guard":
        return yield* grammar.statement.encode({
          _tag: "Guard",
          ...(statement.column === undefined ? {} : { column: statement.column }),
          message: statement.message,
          ...relation(statement.table),
        });
      case "CreateSchema":
        return yield* grammar.createSchema.encode({ ...statement.definition, ifNotExists: false });
      case "DropSchema":
        return yield* grammar.statement.encode({ _tag: "DropSchema", name: statement.name });
      case "DropView":
        return yield* drop("DropView", statement.view);
      case "DropIndex":
        return yield* drop("DropIndex", { name: statement.name, schema: statement.schema });
      case "CopyOut":
        return yield* grammar.statement.encode({
          _tag: "CreateTemporaryTable",
          columns: statement.columns.map(reference),
          name: statement.copy,
          source: relation(statement.table),
        });
      case "DropTable":
        return yield* drop("DropTable", statement.table);
      case "RenameTable":
        return yield* alter(statement.table, { _tag: "RenameTo", target: statement.target });
      case "AlterTable":
        return yield* alter(statement.table, statement.action);
      case "CreateTable":
        return yield* grammar.createTable.encode({ ...statement.definition, ifNotExists: false });
      case "CopyIn":
        return yield* grammar.statement.encode({
          _tag: "Insert",
          columns: statement.columns,
          ...relation(statement.table),
          source: copyRelation(statement.copy),
          values: statement.values,
        });
      case "DropCopy":
        return yield* grammar.statement.encode({
          _tag: "DropTable",
          ...copyRelation(statement.copy),
        });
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
