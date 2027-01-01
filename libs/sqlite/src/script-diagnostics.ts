// The precondition failures of toDatabaseSchema that the language service shows for one document
// (ADR 0036 Decision 6). Another document may declare what this one never does.
import { scriptDiagnosticsFrame } from "@uncutsql/core";
import type { DiffDiagnostic, ScriptDiagnosticsAdapter } from "@uncutsql/core";

import { toDatabaseSchema } from "./database.ts";
import { triggerReferences, viewReferences } from "./references.ts";
import { foldIdentifier } from "./schema-identity.ts";
import type { Statement } from "./schema-rule.ts";

interface Name {
  readonly name: string;
  /** Folded. */
  readonly schema: string;
}

const undeclared: ReadonlySet<string> = new Set([
  "UndeclaredIndex",
  "UndeclaredTable",
  "UndeclaredTrigger",
  "UndeclaredView",
]);

/** A reference that only resolves at the end of the script, reported at the statement holding it. */
const atEnd = ({ message }: DiffDiagnostic) => message.endsWith("at the end of the script");

/** The names the document gives to relations and to triggers. */
const declaredNames = (statements: readonly Statement[]) => {
  const relations: Name[] = [];
  const triggers: Name[] = [];
  for (const statement of statements) {
    switch (statement._tag) {
      case "AlterTableRename": {
        relations.push({
          name: foldIdentifier(statement.newName),
          schema: foldIdentifier(statement.schema ?? "main"),
        });
        break;
      }
      case "CreateIndex":
      case "CreateTable":
      case "CreateTableAs":
      case "CreateTrigger":
      case "CreateView":
      case "CreateVirtualTable": {
        const temporary = "temporary" in statement && statement.temporary;
        (statement._tag === "CreateTrigger" ? triggers : relations).push({
          name: foldIdentifier(statement.name),
          schema: foldIdentifier(statement.schema ?? (temporary ? "temp" : "main")),
        });
        break;
      }
      default: {
        break;
      }
    }
  }
  return { relations, triggers };
};

/** Whether a failure is about an object that the document never declares. */
const external = (statements: readonly Statement[]) => {
  const { relations, triggers } = declaredNames(statements);
  const has = (names: readonly Name[], name: string, schema: string) =>
    names.some(
      (item) =>
        item.name === foldIdentifier(name) &&
        // `main` is also what a diagnostic says of an unqualified name.
        (foldIdentifier(schema) === "main" || item.schema === foldIdentifier(schema)),
    );
  /** The names that views and triggers read, and the document never declares, as written. */
  let missing: readonly string[] | undefined;
  const missingReads = () =>
    (missing ??= statements
      .flatMap((statement) =>
        statement._tag === "CreateView"
          ? viewReferences(statement)
          : statement._tag === "CreateTrigger"
            ? triggerReferences(statement)
            : [],
      )
      .filter((item) => !has(relations, item.name, item.schema ?? "main"))
      .map((item) => (item.schema === undefined ? item.name : `${item.schema}.${item.name}`)));
  return (statement: Statement, diagnostic: DiffDiagnostic) => {
    if (atEnd(diagnostic)) {
      return false;
    }
    // A rename that a view or trigger refuses because of a name another document may declare.
    if (diagnostic.code === "DependentObject" && statement._tag === "AlterTableRename") {
      return missingReads().some((name) => diagnostic.message.includes(` reads ${name}, `));
    }
    if (
      diagnostic.code === "DependentObject" &&
      (statement._tag === "AlterTableDropColumn" || statement._tag === "AlterTableRenameColumn")
    ) {
      const message = foldIdentifier(diagnostic.message);
      return missingReads().some((name) => message.includes(`: table ${name} is not declared`));
    }
    return (
      undeclared.has(diagnostic.code) &&
      !has(
        diagnostic.code === "UndeclaredTrigger" ? triggers : relations,
        diagnostic.table.name,
        diagnostic.table.catalog ?? "main",
      )
    );
  };
};

export interface ScriptDiagnostics {
  /** The statements that did not apply. */
  readonly failed: ReadonlySet<number>;
  /** The diagnostics to show, by statement index. */
  readonly shown: ReadonlyMap<number, readonly DiffDiagnostic[]>;
}

/**
 * The SQLite adapter of the core frame: external diagnostics are suppressed, a reference that
 * only resolves at the end of the script is shown but does not fail its statement, and the
 * result is exactly `failed` and `shown`. A failure that is not a `SchemaDiffError` is empty,
 * which the frame's default answers.
 */
const adapter: ScriptDiagnosticsAdapter<Statement, ScriptDiagnostics> = {
  record: (accumulator, diagnostic, index) => {
    if (!atEnd(diagnostic)) {
      accumulator.failed.add(index!);
    }
    accumulator.shown.set(index!, [...(accumulator.shown.get(index!) ?? []), diagnostic]);
  },
  result: ({ failed, shown }) => ({ failed, shown }),
  visitor: (statements) => {
    const isExternal = external(statements);
    return (statement, diagnostic) => isExternal(statement!, diagnostic);
  },
};

export const scriptDiagnostics = (statements: readonly Statement[]): ScriptDiagnostics =>
  scriptDiagnosticsFrame(statements, (all) => toDatabaseSchema(all), adapter);
