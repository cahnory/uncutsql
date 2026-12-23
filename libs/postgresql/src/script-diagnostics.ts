// The precondition failures of toDatabaseSchema that the language service shows for one document
// (ADR 0036 Decision 6). Another document may declare what this one never does.
import { Effect } from "effect";

import { NotModelledYet, OpaqueStatement, UnmatchedTransaction } from "@uncutsql/core";
import type { DiffDiagnostic } from "@uncutsql/core";

import type { Statement } from "./codecs/schema.ts";
import { toDatabaseSchema } from "./database.ts";
import { userMappingId } from "./model/foreign-data.ts";
import { defaultNamespace } from "./model/identity.ts";
import { schemaName } from "./model/schema-elements.ts";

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
  const eventTriggers = new Set<string>();
  const publications = new Set<string>();
  const subscriptions = new Set<string>();
  const languages = new Set<string>();
  const operators = new Set<string>();
  const casts = new Set<string>();
  const foreignDataWrappers = new Set<string>();
  const servers = new Set<string>();
  const roles = new Set<string>();
  const databases = new Set<string>();
  const tablespaces = new Set<string>();
  const userMappings = new Set<string>();
  const operatorClasses = new Set<string>();
  const operatorFamilies = new Set<string>();
  /** Parsers, templates and dictionaries, as `kind:name`. */
  const textSearch = new Set<string>();
  const rules = new Set<string>();
  const policies = new Set<string>();
  const add = (schema: string | undefined, name: string) => {
    qualified.add(`${schema ?? defaultNamespace}.${name}`);
  };
  const relation = (schema: string | undefined, name: string) => {
    add(schema, name);
    relations.add(`${schema ?? defaultNamespace}.${name}`);
  };
  for (const statement of statements) {
    switch (statement._tag) {
      case "CreateSequence": {
        if (statement.persistence === "TEMPORARY") {
          add("pg_temp", statement.name);
        } else {
          relation(statement.schema, statement.name);
        }
        break;
      }
      case "CreateForeignTable":
      case "CreateIndex":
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
      case "AlterMaterializedView": {
        for (const action of statement.actions) {
          if (action._tag === "RenameTable") {
            relation(statement.schema, action.target);
          } else if (action._tag === "SetSchema") {
            relation(action.schema, statement.name);
          }
        }
        break;
      }
      case "AlterView": {
        if (statement.action._tag === "RenameTable") {
          relation(statement.schema, statement.action.target);
        } else if (statement.action._tag === "SetSchema") {
          relation(statement.action.schema, statement.name);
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
      case "CreateAggregate":
      case "CreateFunction":
      case "DeclareExternalFunction":
      case "DeclareExternalType": {
        add(statement.schema, statement.name);
        break;
      }
      case "AlterDomainRename":
      case "AlterFunctionRename":
      case "AlterTypeRename": {
        add(statement.schema, statement.target);
        break;
      }
      case "AlterDomainSetSchema":
      case "AlterFunctionSetSchema":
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
        const name = schemaName(statement);
        if (name !== undefined) {
          namespaces.add(name);
        }
        break;
      }
      case "AlterSchemaRename": {
        namespaces.add(statement.target);
        break;
      }
      case "CreateTrigger": {
        triggers.add(statement.name);
        break;
      }
      case "AlterTriggerRename": {
        triggers.add(statement.to);
        break;
      }
      case "CreateRule": {
        rules.add(statement.name);
        break;
      }
      case "AlterRuleRename": {
        rules.add(statement.to);
        break;
      }
      case "CreatePolicy": {
        policies.add(statement.name);
        break;
      }
      case "AlterPolicyRename": {
        policies.add(statement.to);
        break;
      }
      case "CreateEventTrigger": {
        eventTriggers.add(statement.name);
        break;
      }
      case "CreatePublication": {
        publications.add(statement.name);
        break;
      }
      case "AlterPublicationRename": {
        publications.add(statement.to);
        break;
      }
      case "CreateSubscription": {
        subscriptions.add(statement.name);
        break;
      }
      case "AlterSubscriptionRename": {
        subscriptions.add(statement.to);
        break;
      }
      case "AlterEventTriggerRename": {
        eventTriggers.add(statement.to);
        break;
      }
      case "CreateLanguage": {
        languages.add(statement.name);
        break;
      }
      // A class names its family, which it creates when no `FAMILY` is written.
      case "CreateOperatorClass": {
        operatorClasses.add(statement.name);
        if (statement.family === undefined) {
          operatorFamilies.add(statement.name);
        }
        break;
      }
      case "CreateOperatorFamily": {
        operatorFamilies.add(statement.name);
        break;
      }
      case "AlterOperatorClassRename": {
        operatorClasses.add(statement.to);
        break;
      }
      case "AlterOperatorFamilyRename": {
        operatorFamilies.add(statement.to);
        break;
      }
      case "AlterLanguageRename": {
        languages.add(statement.to);
        break;
      }
      case "CreateForeignDataWrapper": {
        foreignDataWrappers.add(statement.name);
        break;
      }
      case "AlterForeignDataWrapperRename": {
        foreignDataWrappers.add(statement.to);
        break;
      }
      case "DeclareExternalRole": {
        roles.add(statement.name);
        break;
      }
      case "DeclareExternalDatabase":
      case "CreateDatabase": {
        databases.add(statement.name);
        break;
      }
      case "AlterDatabaseRename": {
        databases.add(statement.newName);
        break;
      }
      case "DeclareExternalTablespace":
      case "CreateTablespace": {
        tablespaces.add(statement.name);
        break;
      }
      case "AlterTablespaceRename": {
        tablespaces.add(statement.newName);
        break;
      }
      case "CreateServer": {
        servers.add(statement.name);
        break;
      }
      case "AlterServerRename": {
        servers.add(statement.to);
        break;
      }
      case "CreateUserMapping": {
        userMappings.add(userMappingId(statement.role, statement.server));
        break;
      }
      case "CreateTextSearchConfiguration":
      case "CreateTextSearchParser":
      case "CreateTextSearchTemplate":
      case "CreateTextSearchDictionary": {
        textSearch.add(
          `${statement._tag.slice("CreateTextSearch".length).toLowerCase()}:${statement.name}`,
        );
        break;
      }
      case "AlterTextSearchRename": {
        textSearch.add(`${statement.kind}:${statement.target}`);
        break;
      }
      case "CreateCast": {
        casts.add(`${statement.source.name}>${statement.target.name}`);
        break;
      }
      case "CreateOperator": {
        // A link names a shell the statement creates.
        operators.add(statement.name);
        for (const link of [statement.commutator, statement.negator]) {
          if (link !== undefined) {
            operators.add(link.name);
          }
        }
        break;
      }
      default: {
        break;
      }
    }
  }
  return {
    casts,
    databases,
    eventTriggers,
    extensions,
    foreignDataWrappers,
    languages,
    namespaces,
    operatorClasses,
    operatorFamilies,
    operators,
    policies,
    publications,
    qualified,
    relations,
    roles,
    rules,
    servers,
    subscriptions,
    tablespaces,
    textSearch,
    triggers,
    userMappings,
  };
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
    if (code === "UndeclaredEventTrigger") {
      // The event trigger may be declared by another document.
      return (
        "name" in statement &&
        typeof statement.name === "string" &&
        !names.eventTriggers.has(statement.name)
      );
    }
    if (code === "UndeclaredPublication") {
      // The publication may be declared by another document.
      return statement._tag === "DropPublication"
        ? statement.names.some((name) => !names.publications.has(name))
        : "name" in statement &&
            typeof statement.name === "string" &&
            !names.publications.has(statement.name);
    }
    if (code === "UndeclaredSubscription") {
      // The subscription may be declared by another document.
      return "name" in statement && typeof statement.name === "string"
        ? !names.subscriptions.has(statement.name)
        : false;
    }
    if (code === "UndeclaredLanguage") {
      // The language may be declared by another document: a routine names it in its options.
      const named =
        statement._tag === "CreateFunction"
          ? statement.options.find((option) => option._tag === "Language")?.name
          : "name" in statement && typeof statement.name === "string"
            ? statement.name
            : undefined;
      return named !== undefined && !names.languages.has(named);
    }
    if (code === "UndeclaredUserMapping") {
      // The user mapping may be declared by another document.
      return (
        (statement._tag === "AlterUserMapping" || statement._tag === "DropUserMapping") &&
        !names.userMappings.has(userMappingId(statement.role, statement.server))
      );
    }
    if (code === "UndeclaredForeignDataWrapper" || code === "UndeclaredServer") {
      // The wrapper or server may be declared by another document: a server names its wrapper.
      const named =
        statement._tag === "CreateServer" && code === "UndeclaredForeignDataWrapper"
          ? statement.wrapper
          : statement._tag === "DropForeignDataWrapper" || statement._tag === "DropServer"
            ? statement.names[0]
            : statement._tag === "CreateUserMapping" ||
                statement._tag === "AlterUserMapping" ||
                statement._tag === "DropUserMapping" ||
                statement._tag === "CreateForeignTable" ||
                statement._tag === "ImportForeignSchema"
              ? statement.server
              : "name" in statement && typeof statement.name === "string"
                ? statement.name
                : undefined;
      return (
        named !== undefined &&
        !(code === "UndeclaredServer" ? names.servers : names.foreignDataWrappers).has(named)
      );
    }
    if (code === "UndeclaredRole") {
      // The role may be declared by another document: `DECLARE EXTERNAL ROLE` there.
      const named = /: role "(.*)" does not exist$/.exec(message)?.[1];
      return named !== undefined && !names.roles.has(named);
    }
    if (code === "UndeclaredDatabase") {
      // The database may be declared by another document: `DECLARE EXTERNAL DATABASE` there.
      const named = /: (?:template )?database "(.*)" does not exist$/.exec(message)?.[1];
      return named !== undefined && !names.databases.has(named);
    }
    if (code === "UndeclaredTablespace") {
      // The tablespace may be declared by another document: `DECLARE EXTERNAL TABLESPACE` there.
      const named = /: tablespace "(.*)" does not exist$/.exec(message)?.[1];
      return named !== undefined && !names.tablespaces.has(named);
    }
    if (code === "UndeclaredCast") {
      // The cast may be declared by another document.
      return (
        statement._tag === "DropCast" &&
        !names.casts.has(`${statement.source.name}>${statement.target.name}`)
      );
    }
    if (code.startsWith("UndeclaredTextSearch")) {
      // The object may be declared by another document: the statement's own name, or the template a
      // dictionary names.
      const kind = code.slice("UndeclaredTextSearch".length).toLowerCase();
      // A configuration names its parser and its source, and a mapping its dictionaries.
      const referenced =
        statement._tag === "CreateTextSearchDictionary" && kind === "template"
          ? [statement.template]
          : statement._tag === "CreateTextSearchConfiguration" && kind === "parser"
            ? [statement.parser]
            : statement._tag === "CreateTextSearchConfiguration" && kind === "configuration"
              ? [statement.copy]
              : statement._tag === "AlterTextSearchMapping" && kind === "dictionary"
                ? statement.action === "replace"
                  ? [statement.old, statement.new]
                  : statement.action === "drop"
                    ? []
                    : statement.dictionaries
                : undefined;
      const named =
        statement._tag === "DropTextSearch"
          ? statement.names.map((item) => item.name)
          : referenced !== undefined
            ? referenced.flatMap((item) => (item === undefined ? [] : [item.name]))
            : "name" in statement && typeof statement.name === "string"
              ? [statement.name]
              : [];
      return named.some((name) => !names.textSearch.has(`${kind}:${name}`));
    }
    if (code === "UndeclaredOperator") {
      // The operator may be declared by another document.
      const named =
        statement._tag === "DropOperator"
          ? statement.operators.map((item) => item.name)
          : "name" in statement && typeof statement.name === "string"
            ? [statement.name]
            : [];
      return named.some((name) => !names.operators.has(name));
    }
    if (
      (code === "UndeclaredOperatorClass" || code === "UndeclaredOperatorFamily") &&
      /^(Alter|Create|Drop)Operator(Class|Family)/.test(statement._tag)
    ) {
      // The class or family may be declared by another document: the statement's own name, the
      // family a class joins, or a sort family.
      const written = statement as {
        readonly family?: { readonly name: string };
        readonly items?: readonly { readonly orderBy?: { readonly name: string } }[];
        readonly name: string;
      };
      const families = [
        ...(written.family === undefined ? [] : [written.family.name]),
        ...(written.items ?? []).flatMap((item) =>
          item.orderBy === undefined ? [] : [item.orderBy.name],
        ),
        ...(statement._tag.includes("Family") ? [written.name] : []),
      ];
      return code === "UndeclaredOperatorClass"
        ? !names.operatorClasses.has(written.name)
        : families.some((name) => !names.operatorFamilies.has(name));
    }
    if (code === "UndeclaredPolicy") {
      // The policy may be declared by another document.
      if (
        (statement._tag === "DropPolicy" ||
          statement._tag === "AlterPolicyChange" ||
          statement._tag === "AlterPolicyRename") &&
        !names.policies.has(statement.name)
      ) {
        return true;
      }
    }
    if (code === "UndeclaredRule") {
      // The rule may be declared by another document.
      const named =
        statement._tag === "DropRule" || statement._tag === "AlterRuleRename"
          ? [statement.name]
          : statement._tag === "AlterTable"
            ? statement.actions.flatMap((action) =>
                action._tag === "SetRule" ? [action.name] : [],
              )
            : [];
      if (named.some((name) => !names.rules.has(name))) {
        return true;
      }
    }
    if (code === "UndeclaredTrigger") {
      // The trigger may be declared by another document.
      const named =
        statement._tag === "DropTrigger" ||
        statement._tag === "AlterTriggerDependsOn" ||
        statement._tag === "AlterTriggerRename"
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

export const scriptDiagnostics = (statements: readonly Statement[]): ScriptDiagnostics => {
  const failed = new Set<number>();
  const shown = new Map<number, DiffDiagnostic[]>();
  const result = Effect.runSync(Effect.result(toDatabaseSchema(statements)));
  if (result._tag === "Success") {
    return { failed, hasLocalFailure: false, shown };
  }
  const isExternal = external(statements);
  let hasLocalFailure = false;
  for (const diagnostic of result.failure.diagnostics) {
    const index = diagnostic.statement;
    if (index !== undefined && isExternal(statements[index]!, diagnostic)) {
      continue;
    }
    hasLocalFailure = true;
    if (
      index === undefined ||
      !(preconditions.test(diagnostic.code) || outcomes.has(diagnostic.code))
    ) {
      continue;
    }
    failed.add(index);
    shown.set(index, [...(shown.get(index) ?? []), diagnostic]);
  }
  return { failed, hasLocalFailure, shown };
};
