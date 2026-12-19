// The precondition failures of toDatabaseSchema that the language service shows for one document
// (ADR 0036 Decision 6). Another document may declare what this one never does.
import {
  NotModelledYet,
  OpaqueStatement,
  scriptDiagnosticsFrame,
  UnmatchedTransaction,
} from "@uncutsql/core";
import type { DiffDiagnostic, ScriptDiagnosticsAdapter } from "@uncutsql/core";

import type { Statement } from "./codecs/schema.ts";
import { toDatabaseSchema } from "./database.ts";
import { defaultNamespace } from "./model/identity.ts";

/**
 * The codes of failed preconditions (ADR 0036 Decision 3). Other diagnostics are limits of the
 * model, which the CLI reports.
 */
const preconditions =
  /^(?:Undeclared\w+|Duplicate\w+|RelationNameCollision|IgnoredIfNotExists|AlterTableTargetNotTable|WrongObjectKind|DependentObject|IncompatibleChange|UnknownEnumValue|MissingReferencedKey|PredefinedNamespace|NotASequence|SequenceOwner\w+|InvalidColumnDefault|UnreproducibleTriggerState)$/;

/**
 * The statement outcomes of ADR 0053 (Decision 3.3). The language service shows them at their
 * statement too; the other model limits are left to the CLI.
 */
const outcomes: ReadonlySet<string> = new Set([
  NotModelledYet,
  OpaqueStatement,
  UnmatchedTransaction,
]);

/** The names that the statements of a document give to objects. */
export const declaredNames = (statements: readonly Statement[]) => {
  /** Relations, types and functions, as `schema.name`. */
  const qualified = new Set<string>();
  const relations = new Set<string>();
  const extensions = new Set<string>();
  const namespaces = new Set<string>();
  const triggers = new Set<string>();
  const add = (schema: string | undefined, name: string) => {
    qualified.add(`${schema ?? defaultNamespace}.${name}`);
  };
  const relation = (schema: string | undefined, name: string) => {
    add(schema, name);
    relations.add(`${schema ?? defaultNamespace}.${name}`);
  };
  for (const statement of statements) {
    switch (statement._tag) {
      case "CreateIndex":
      case "CreateSequence":
      case "CreateTable":
      case "CreateView":
      case "DeclareExternalTable": {
        // An unnamed index has the name its replay derives.
        if (statement.name !== undefined) {
          relation(statement.schema, statement.name);
        }
        break;
      }
      case "CreateTemporaryTable": {
        add("pg_temp", statement.table.name);
        break;
      }
      case "CreateTableAs": {
        if (statement.persistence === "TEMP" || statement.persistence === "TEMPORARY") {
          add("pg_temp", statement.name);
        } else {
          relation(statement.schema, statement.name);
        }
        break;
      }
      case "AlterTable": {
        for (const action of statement.actions) {
          if (action._tag === "RenameTable") {
            relation(statement.schema, action.target);
          } else if (action._tag === "SetSchema") {
            relation(action.schema, statement.table);
          }
        }
        break;
      }
      case "AlterSequenceRename": {
        relation(statement.schema, statement.target);
        break;
      }
      case "AlterSequenceSetSchema": {
        relation(statement.target, statement.name);
        break;
      }
      case "CreateCollation":
      case "CreateCollationFrom":
      case "CreateBaseType":
      case "CreateCompositeType":
      case "CreateDomain":
      case "CreateEnumType":
      case "CreateRangeType":
      case "CreateShellType":
      case "CreateFunction":
      case "DeclareExternalFunction":
      case "DeclareExternalType": {
        add(statement.schema, statement.name);
        break;
      }
      case "AlterDomainRename":
      case "AlterTypeRename": {
        add(statement.schema, statement.target);
        break;
      }
      case "AlterDomainSetSchema":
      case "AlterTypeSetSchema": {
        add(statement.target, statement.name);
        break;
      }
      case "CreateExtension":
      case "DeclareExternalExtension": {
        extensions.add(statement.name);
        break;
      }
      case "CreateSchema": {
        namespaces.add(statement.name);
        break;
      }
      case "CreateTrigger": {
        triggers.add(statement.name);
        break;
      }
      default: {
        break;
      }
    }
  }
  return { extensions, namespaces, qualified, relations, triggers };
};

const escaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether an `Undeclared…` failure is about an object that the document never declares. */
const external = (statements: readonly Statement[]) => {
  const names = declaredNames(statements);
  const longest = [...names.qualified].toSorted((a, b) => b.length - a.length);
  return (statement: Statement, { code, message, table }: DiffDiagnostic) => {
    if (!code.startsWith("Undeclared") || message.includes("declared later")) {
      return false;
    }
    if (code === "UndeclaredNamespace") {
      return !names.namespaces.has(table.schema ?? table.name);
    }
    const extension = / is provided by extension ([^\s,]+),/.exec(message)?.[1];
    if (extension !== undefined) {
      return !names.extensions.has(extension);
    }
    if (code === "UndeclaredExtension") {
      // A requirement of a declared extension names the one that is missing.
      return statement._tag === "CreateExtension" || !names.extensions.has(table.name);
    }
    if (code === "UndeclaredTrigger") {
      // The trigger may be declared by another document.
      const named =
        statement._tag === "DropTrigger"
          ? [statement.name]
          : statement._tag === "AlterTable"
            ? statement.actions.flatMap((action) =>
                action._tag === "SetTriggerState" && typeof action.trigger === "object"
                  ? [action.trigger.name]
                  : [],
              )
            : [];
      if (named.some((name) => !names.triggers.has(name))) {
        return true;
      }
    }
    // Every `schema.name` of the message, the missing one among them, must be declared here.
    let rest = message;
    for (const name of longest) {
      rest = rest.replaceAll(
        new RegExp(`(?<![\\w$.])${escaped(name)}(?![\\w$])(\\.[\\w$]+)?`, "g"),
        "§",
      );
    }
    return rest === message || /[\w$"]\.[\w$"]/.test(rest);
  };
};

export interface ScriptDiagnostics {
  /** The statements that did not apply. */
  readonly failed: ReadonlySet<number>;
  /** Whether conversion failed for a reason other than a dependency in another document. */
  readonly hasLocalFailure: boolean;
  /** The diagnostics to show, by statement index. */
  readonly shown: ReadonlyMap<number, readonly DiffDiagnostic[]>;
}

/**
 * The PostgreSQL adapter of the core frame: external diagnostics are suppressed before anything
 * else, every other diagnostic is a local failure, and only precondition and outcome codes at a
 * statement are failed and shown (ADR 0036 Decisions 3 and 6, ADR 0053 Decision 3.3). The frame's
 * default maps a non-`SchemaDiffError` to an empty result; PostgreSQL replay declares only that
 * error, so this broadens only the out-of-contract failure path, characterized in core's tests.
 */
const adapter: ScriptDiagnosticsAdapter<Statement, ScriptDiagnostics> = {
  record: (accumulator, diagnostic, index) => {
    accumulator.localFailure = true;
    if (
      index === undefined ||
      !(preconditions.test(diagnostic.code) || outcomes.has(diagnostic.code))
    ) {
      return;
    }
    accumulator.failed.add(index);
    accumulator.shown.set(index, [...(accumulator.shown.get(index) ?? []), diagnostic]);
  },
  result: ({ failed, localFailure, shown }) => ({ failed, hasLocalFailure: localFailure, shown }),
  visitor: (statements) => {
    const isExternal = external(statements);
    return (statement, diagnostic, index) =>
      index !== undefined && isExternal(statement!, diagnostic);
  },
};

export const scriptDiagnostics = (statements: readonly Statement[]): ScriptDiagnostics =>
  scriptDiagnosticsFrame(statements, (all) => toDatabaseSchema(all), adapter);
