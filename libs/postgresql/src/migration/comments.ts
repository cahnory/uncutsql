// Phase 12c of ADR 0029 Decision 3: the `COMMENT ON` statements of a migration.
import { functionKey, schemaValueEqual, textSearchTargetKind, triggerKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseDomain,
  DatabaseFunction,
  DatabaseSchema,
  MigrationProcedure,
  CommentTarget as ModelTarget,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { CommentTarget } from "../codecs/comment.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { defaultComment, functionComments, textSearchCommentKind } from "../model/comments.ts";
import { domainChecks, notNullOf } from "../model/domains.ts";
import { isForeignTable } from "../model/foreign-tables.ts";
import { typeSyntax, typeValue } from "../model/functions.ts";
import { defaultNamespace, predefinedNamespaces, predefinedOption } from "../model/identity.ts";
import { viewColumns } from "../model/triggers.ts";
import { isMaterialized } from "../model/views.ts";
import { namedConstraints, resolvedTableKey } from "./names.ts";
import type { MigrationOperation, MigrationStep } from "./plan.ts";

/** The object a statement of phase 12c is on, as one string. */
const slot = (...parts: readonly string[]): string => JSON.stringify(parts);

/** The slot of a column, by its table and name. */
export const columnSlot = (table: TableIdentity, name: string): string =>
  slot("column", resolvedTableKey(table), name);

/** The slot of a constraint, by its table and its written or derived name. */
export const constraintSlot = (table: TableIdentity, name: string): string =>
  slot("constraint", resolvedTableKey(table), name);

/** The slot of an index, by its table and name. */
export const indexSlot = (table: TableIdentity, name: string): string =>
  slot("index", resolvedTableKey(table), name);

export interface CommentPhase {
  readonly after: DatabaseSchema;
  /** The before model, with the enum renames of the migration applied. */
  readonly before: DatabaseSchema;
  /** Slots of the constraints that continue a before constraint with another comment. */
  readonly changedConstraints: ReadonlySet<string>;
  /** Slots of the columns that the migration adds again for a type change answered `migrate`. */
  readonly createdColumns: ReadonlySet<string>;
  /** Slots of the constraints that the migration adds, including those it dropped before. */
  readonly createdConstraints: ReadonlySet<string>;
  /** Slots of the indexes of existing tables that phase 12 creates, again or not. */
  readonly createdIndexes: ReadonlySet<string>;
  readonly procedures: readonly MigrationProcedure[];
  /** Keys of the functions that are dropped and created. */
  readonly recreatedFunctions: ReadonlySet<string>;
  /** The statements that create collations, domains, rules, policies, statistics, event triggers. */
  readonly written: readonly MigrationOperation[];
  /** `triggerKey`s of the triggers that phase 12a creates. */
  readonly writtenTriggers: ReadonlySet<string>;
  /** Keys of the views that phase 12 creates. */
  readonly writtenViews: ReadonlySet<string>;
}

/** The identity a statement names, in the default schema when it names none. */
const statementName = (statement: {
  readonly name?: string;
  readonly schema?: string;
}): TableIdentity => ({ name: statement.name ?? "", schema: statement.schema ?? defaultNamespace });

/** The constraints of a domain a comment can name: its checks, then its `NOT NULL`. */
const domainConstraints = (domain: DatabaseDomain) => [
  ...domainChecks(domain).map((item) => ({ ...item, notNull: false })),
  ...(notNullOf(domain) === undefined ? [] : [{ ...notNullOf(domain)!, notNull: true }]),
];

/** The slots of the objects the procedures create, and of those whose comment they set. */
export const commentSlots = (phase: CommentPhase) => {
  const { after, before } = phase;
  const created = new Set([
    ...phase.createdColumns,
    ...phase.createdConstraints,
    ...phase.createdIndexes,
  ]);
  const changed = new Set(phase.changedConstraints);
  const tables = new Map(after.tables.map((table) => [resolvedTableKey(table.identity), table]));
  const setSlot = (target: ModelTarget): string | undefined => {
    switch (target.kind) {
      case "namespace":
        return slot("namespace", target.identity.name);
      case "extension":
        return slot("extension", target.name);
      case "domain":
      case "enum":
      case "sequence":
      case "table":
      case "type":
      case "view":
        return slot(target.kind, resolvedTableKey(target.identity));
      case "function":
        return slot("function", functionKey(target));
      case "trigger":
        return slot("trigger", resolvedTableKey(target.target), target.name);
      case "eventTrigger":
        return slot("eventTrigger", target.name);
      case "language":
        return slot("language", target.name);
      case "accessMethod":
        return slot("accessMethod", target.name);
      case "publication":
      case "subscription":
        return slot(target.kind, target.name);
      case "transform":
        return slot("transform", JSON.stringify(target.type), target.language);
      case "conversion":
        return slot("conversion", resolvedTableKey(target.identity));
      case "operator":
        return slot(
          "operator",
          resolvedTableKey(target.identity),
          JSON.stringify(target.left ?? null),
          JSON.stringify(target.right),
        );
      case "cast":
        return slot("cast", JSON.stringify(target.source), JSON.stringify(target.target));
      case "foreignDataWrapper":
      case "server":
        return slot(target.kind, target.name);
      case "operatorFamily":
      case "operatorClass":
        return slot(target.kind, resolvedTableKey(target.identity), target.method);
      case "textSearchConfiguration":
      case "textSearchDictionary":
      case "textSearchParser":
      case "textSearchTemplate":
        return slot(target.kind, resolvedTableKey(target.identity));
      case "policy":
      case "rule":
        return slot(target.kind, resolvedTableKey(target.target), target.name);
      case "statistics":
        return slot("statistics", resolvedTableKey(target.identity));
      case "viewColumn":
        return slot("viewColumn", resolvedTableKey(target.view), target.column);
      case "column": {
        const key = resolvedTableKey(target.table);
        const column = tables.get(key)?.columns.find((item) => item.key === target.column);
        return column === undefined ? undefined : slot("column", key, column.name);
      }
      case "index": {
        const key = resolvedTableKey(target.table);
        const index = tables.get(key)?.indexes?.find((item) => item.key === target.index);
        return index === undefined ? undefined : slot("index", key, index.name);
      }
      case "constraint": {
        const table = tables.get(resolvedTableKey(target.table));
        const wanted = target.constraint as unknown as SchemaValue;
        const found = (table === undefined ? [] : namedConstraints(table)).find(
          ({ constraint }) => {
            if (constraint === undefined) {
              return false;
            }
            const { comment: _, ...value }: Constraint = constraint;
            return schemaValueEqual(value as unknown as SchemaValue, wanted);
          },
        );
        return found === undefined ? undefined : constraintSlot(target.table, found.name);
      }
    }
  };
  for (const procedure of phase.procedures) {
    switch (procedure._tag) {
      case "CreateNamespace":
        created.add(slot("namespace", procedure.namespace.name));
        break;
      case "CreateExtension":
        created.add(slot("extension", procedure.extension.name));
        break;
      case "CreateEnum":
        created.add(slot("enum", resolvedTableKey(procedure.enum.identity)));
        break;
      case "CreateType":
        created.add(slot("type", resolvedTableKey(procedure.type.identity)));
        break;
      case "CreateSequence":
        created.add(slot("sequence", resolvedTableKey(procedure.sequence.identity)));
        break;
      case "CreateFunction":
        created.add(slot("function", functionKey(procedure.function)));
        break;
      case "CreateTable": {
        const table = procedure.table;
        const key = resolvedTableKey(table.identity);
        created.add(slot("table", key));
        for (const column of table.columns) {
          created.add(slot("column", key, column.name));
        }
        for (const { name } of namedConstraints(table)) {
          created.add(constraintSlot(table.identity, name));
        }
        for (const index of table.indexes ?? []) {
          created.add(indexSlot(table.identity, index.name));
        }
        break;
      }
      case "AlterTable":
      case "RenameTable": {
        const key = resolvedTableKey(procedure.after.identity);
        for (const change of procedure.changes) {
          if (change._tag === "ColumnAdded") {
            created.add(slot("column", key, change.column.name));
          }
        }
        break;
      }
      case "SetComment": {
        const found = setSlot(procedure.target);
        if (found !== undefined) {
          changed.add(found);
        }
        break;
      }
      case "AlterCollation":
      case "RenameCollation":
        if (procedure.before.comment !== procedure.after.comment) {
          changed.add(slot("collation", resolvedTableKey(procedure.after.identity)));
        }
        break;
      case "AlterDomain":
      case "RenameDomain": {
        const key = resolvedTableKey(procedure.after.identity);
        if (procedure.before.comment !== procedure.after.comment) {
          changed.add(slot("domain", key));
        }
        const [was, now] = [
          domainConstraints(procedure.before),
          domainConstraints(procedure.after),
        ];
        for (const item of now) {
          const old = item.notNull
            ? was.find((other) => other.notNull)
            : was.find((other) => !other.notNull && other.name === item.name);
          if (old !== undefined && old.comment !== item.comment) {
            changed.add(slot("domainConstraint", key, item.name));
          }
        }
        break;
      }
    }
  }
  // What the statements of the migration create, whole or again: PostgreSQL dropped the comments.
  for (const operation of phase.written) {
    switch (operation._tag) {
      case "CreateCollation":
        created.add(slot("collation", resolvedTableKey(statementName(operation.definition))));
        break;
      case "CreateDomain": {
        const key = resolvedTableKey(statementName(operation.definition));
        created.add(slot("domain", key));
        const domain = (after.domains ?? []).find(
          (item) => resolvedTableKey(item.identity) === key,
        );
        for (const item of domain === undefined ? [] : domainConstraints(domain)) {
          created.add(slot("domainConstraint", key, item.name));
        }
        break;
      }
      case "AlterDomain":
        if (operation.statement._tag === "AlterDomainAddConstraint") {
          const { name } = operation.statement.constraint;
          if (name !== undefined) {
            created.add(
              slot("domainConstraint", resolvedTableKey(statementName(operation.statement)), name),
            );
          }
        }
        break;
      case "CreateRule":
      case "CreatePolicy":
        // `CREATE OR REPLACE RULE` keeps the comment of the rule it replaces.
        if (!("orReplace" in operation.definition && operation.definition.orReplace === true)) {
          created.add(
            slot(
              operation._tag === "CreateRule" ? "rule" : "policy",
              resolvedTableKey({
                name: operation.definition.table,
                schema: operation.definition.schema ?? defaultNamespace,
              }),
              operation.definition.name,
            ),
          );
        }
        break;
      case "CreateStatistics":
        created.add(slot("statistics", resolvedTableKey(statementName(operation.definition))));
        break;
      case "CreateEventTrigger":
        created.add(slot("eventTrigger", operation.definition.name));
        break;
      case "CreateAccessMethod":
        created.add(slot("accessMethod", operation.definition.name));
        break;
      case "CreateConversion":
        created.add(
          slot(
            "conversion",
            resolvedTableKey({
              name: operation.definition.name,
              schema: operation.definition.schema ?? defaultNamespace,
            }),
          ),
        );
        break;
      case "CreateTextSearch": {
        const kind = operation.definition._tag.slice("CreateTextSearch".length).toLowerCase();
        created.add(
          slot(
            `textSearch${kind[0]!.toUpperCase()}${kind.slice(1)}`,
            resolvedTableKey({
              name: operation.definition.name,
              schema: operation.definition.schema ?? defaultNamespace,
            }),
          ),
        );
        break;
      }
      case "CreateForeignData":
        if (operation.definition._tag !== "CreateUserMapping") {
          created.add(
            slot(
              operation.definition._tag === "CreateServer" ? "server" : "foreignDataWrapper",
              operation.definition.name,
            ),
          );
        }
        break;
      case "CreatePublication":
        created.add(slot("publication", operation.definition.name));
        break;
      case "CreateSubscription":
        created.add(slot("subscription", operation.definition.name));
        break;
      case "CreateCast":
        created.add(
          slot(
            "cast",
            JSON.stringify(typeValue(operation.definition.source as never, [])),
            JSON.stringify(typeValue(operation.definition.target as never, [])),
          ),
        );
        break;
      case "CreateOperator":
        created.add(
          slot(
            "operator",
            resolvedTableKey({
              name: operation.definition.name,
              schema: operation.definition.schema ?? defaultNamespace,
            }),
            JSON.stringify(
              operation.definition.left === undefined
                ? null
                : typeValue(operation.definition.left.type as never, []),
            ),
            JSON.stringify(typeValue(operation.definition.right!.type as never, [])),
          ),
        );
        break;
      case "CreateOperatorFamily":
      case "CreateOperatorClass":
        created.add(
          slot(
            operation._tag === "CreateOperatorFamily" ? "operatorFamily" : "operatorClass",
            resolvedTableKey({
              name: operation.definition.name,
              schema: operation.definition.schema ?? defaultNamespace,
            }),
            operation.definition.method,
          ),
        );
        break;
      case "CreateTransform":
        // `CREATE OR REPLACE TRANSFORM` keeps the comment of the transform it replaces.
        if (operation.definition.orReplace !== true) {
          created.add(
            slot(
              "transform",
              JSON.stringify(typeValue(operation.definition.type as never, [])),
              operation.definition.language,
            ),
          );
        }
        break;
      case "CreateLanguage":
        // `CREATE OR REPLACE LANGUAGE` keeps the comment of the language it replaces.
        if (operation.definition.orReplace !== true) {
          created.add(slot("language", operation.definition.name));
        }
        break;
    }
  }
  // Recreated objects: PostgreSQL dropped their comments with them.
  for (const key of phase.recreatedFunctions) {
    created.add(slot("function", key));
  }
  for (const trigger of after.triggers ?? []) {
    if (phase.writtenTriggers.has(triggerKey(trigger))) {
      created.add(slot("trigger", resolvedTableKey(trigger.target), trigger.name));
    }
  }
  for (const view of after.views ?? []) {
    const key = resolvedTableKey(view.identity);
    if (phase.writtenViews.has(key)) {
      created.add(slot("view", key));
      for (const column of Object.keys(view.columnComments ?? {})) {
        created.add(slot("viewColumn", key, column));
      }
    }
  }
  // Core pairs functions by signature, so it reports no comment change across an enum rename.
  const previous = new Map((before.functions ?? []).map((fn) => [functionKey(fn), fn]));
  for (const fn of after.functions ?? []) {
    const old = previous.get(functionKey(fn));
    if (old !== undefined && old.comment !== fn.comment) {
      changed.add(slot("function", functionKey(fn)));
    }
  }
  return { changed, created, slotOf: setSlot };
};

const functionTarget = (fn: DatabaseFunction): CommentTarget =>
  // The target does not depend on the text.
  functionComments({ ...fn, comment: "x" })[0]!.target;

type CommentOn = Extract<MigrationOperation, { readonly _tag: "CommentOn" }>;

/**
 * Moves the comments of the indexes built after `COMMIT` out of phase 12c: each follows its build,
 * since the index exists only then (ADR 0030 Decision 3).
 */
export const splitIndexComments = (
  comments: readonly MigrationOperation[],
  builds: readonly Extract<MigrationOperation, { readonly _tag: "CreateIndex" }>[],
): {
  readonly steps: readonly MigrationStep[];
  readonly transaction: readonly MigrationOperation[];
} => {
  const moved = new Set<MigrationOperation>();
  const steps = builds.flatMap((build): MigrationStep[] => {
    const { name, schema } = build.definition;
    const found = comments.find(
      (item): item is CommentOn =>
        item._tag === "CommentOn" &&
        item.target.kind === "INDEX" &&
        item.target.name === name &&
        item.target.schema === schema,
    );
    if (found === undefined) {
      return [build];
    }
    moved.add(found);
    return [build, found];
  });
  return { steps, transaction: comments.filter((item) => !moved.has(item)) };
};

/**
 * Phase 12c: at most one `COMMENT ON` per object, in model order. A created or recreated object
 * gets its comment; a changed kept one gets its new text, its default comment, or `IS NULL`.
 */
export const commentOperations = (phase: CommentPhase): readonly MigrationOperation[] => {
  const { after, before } = phase;
  const { changed, created } = commentSlots(phase);
  const operations: MigrationOperation[] = [];
  const write = (at: string, comment: string | undefined, target: () => CommentTarget) => {
    // A new object has no comment to remove.
    if (
      comment === undefined
        ? changed.has(at) && !created.has(at)
        : changed.has(at) || created.has(at)
    ) {
      operations.push({
        _tag: "CommentOn",
        target: target(),
        ...(comment === undefined ? {} : { text: comment }),
      });
    }
  };
  /** A removed comment of `public` or an extension gives its default text back. */
  const named = (kind: "extension" | "namespace", name: string, comment: string | undefined) =>
    write(slot(kind, name), comment ?? defaultComment(kind, name), () => ({
      kind: kind === "extension" ? "EXTENSION" : "SCHEMA",
      name,
    }));

  // A predefined schema that the after model no longer lists still exists.
  const listed = new Set((after.namespaces ?? []).map((item) => item.name));
  for (const procedure of phase.procedures) {
    if (procedure._tag !== "DropNamespace") {
      continue;
    }
    const { comment, name, options } = procedure.namespace;
    if (
      comment !== undefined &&
      !listed.has(name) &&
      (predefinedNamespaces.includes(name) || options?.[predefinedOption] === true)
    ) {
      changed.add(slot("namespace", name));
      named("namespace", name, undefined);
    }
  }
  // A created `public` or extension without a comment keeps the default one: nothing to write.
  for (const { comment, name } of after.namespaces ?? []) {
    if (comment !== undefined || changed.has(slot("namespace", name))) {
      named("namespace", name, comment);
    }
  }
  for (const { comment, name } of after.extensions ?? []) {
    if (comment !== undefined || changed.has(slot("extension", name))) {
      named("extension", name, comment);
    }
  }
  for (const kind of ["enum", "sequence"] as const) {
    for (const item of (kind === "enum" ? after.enums : after.sequences) ?? []) {
      write(slot(kind, resolvedTableKey(item.identity)), item.comment, () => ({
        kind: kind === "enum" ? "TYPE" : "SEQUENCE",
        name: item.name,
        schema: item.identity.schema ?? defaultNamespace,
      }));
    }
  }
  for (const item of after.types ?? []) {
    write(slot("type", resolvedTableKey(item.identity)), item.comment, () => ({
      kind: "TYPE",
      name: item.name,
      schema: item.identity.schema ?? defaultNamespace,
    }));
  }
  for (const fn of after.functions ?? []) {
    write(slot("function", functionKey(fn)), fn.comment, () => functionTarget(fn));
  }
  for (const item of after.collations ?? []) {
    write(slot("collation", resolvedTableKey(item.identity)), item.comment, () => ({
      kind: "COLLATION",
      name: item.name,
      schema: item.identity.schema ?? defaultNamespace,
    }));
  }
  for (const item of after.domains ?? []) {
    const key = resolvedTableKey(item.identity);
    const schema = item.identity.schema ?? defaultNamespace;
    write(slot("domain", key), item.comment, () => ({ kind: "DOMAIN", name: item.name, schema }));
    for (const constraint of domainConstraints(item)) {
      write(slot("domainConstraint", key, constraint.name), constraint.comment, () => ({
        domain: item.name,
        kind: "DOMAIN CONSTRAINT",
        name: constraint.name,
        schema,
      }));
    }
  }
  for (const table of after.tables) {
    const key = resolvedTableKey(table.identity);
    const schema = table.identity.schema ?? defaultNamespace;
    write(slot("table", key), table.comment, () => ({
      kind: isForeignTable(table) ? "FOREIGN TABLE" : "TABLE",
      name: table.name,
      schema,
    }));
    for (const column of table.columns) {
      write(slot("column", key, column.name), column.comment, () => ({
        column: column.name,
        kind: "COLUMN",
        schema,
        table: table.name,
      }));
    }
    for (const { constraint, kind, name } of namedConstraints(table)) {
      if (kind !== "NotNull") {
        write(constraintSlot(table.identity, name), constraint?.comment, () => ({
          kind: "CONSTRAINT",
          name,
          schema,
          table: table.name,
        }));
      }
    }
    for (const index of table.indexes ?? []) {
      write(indexSlot(table.identity, index.name), index.comment, () => ({
        kind: "INDEX",
        name: index.name,
        schema,
      }));
    }
  }
  const previousViews = new Map(
    (before.views ?? []).map((view) => [resolvedTableKey(view.identity), view]),
  );
  for (const view of after.views ?? []) {
    const key = resolvedTableKey(view.identity);
    const schema = view.identity.schema ?? defaultNamespace;
    // A view that phase 12 creates has no comment to remove, and may have lost the column.
    const writeView = (at: string, comment: string | undefined, target: () => CommentTarget) => {
      if (comment !== undefined || !phase.writtenViews.has(key)) {
        write(at, comment, target);
      }
    };
    writeView(slot("view", key), view.comment, () => ({
      kind: isMaterialized(view) ? "MATERIALIZED VIEW" : "VIEW",
      name: view.name,
      schema,
    }));
    const comments = view.columnComments ?? {};
    const output = [...(viewColumns(view) ?? view.columns ?? [])];
    const position = (column: string) => {
      const at = output.indexOf(column);
      return at < 0 ? output.length : at;
    };
    const columns = new Set([
      ...Object.keys(comments),
      ...Object.keys(previousViews.get(key)?.columnComments ?? {}),
    ]);
    for (const column of [...columns]
      .sort(compareCodePoints)
      .sort((left, right) => position(left) - position(right))) {
      writeView(
        slot("viewColumn", key, column),
        Object.hasOwn(comments, column) ? comments[column] : undefined,
        () => ({ column, kind: "COLUMN", schema, table: view.name }),
      );
    }
  }
  for (const trigger of after.triggers ?? []) {
    const schema = trigger.target.schema ?? defaultNamespace;
    write(slot("trigger", resolvedTableKey(trigger.target), trigger.name), trigger.comment, () => ({
      kind: "TRIGGER",
      name: trigger.name,
      schema,
      table: trigger.target.name,
    }));
  }
  for (const kind of ["rule", "policy"] as const) {
    for (const item of (kind === "rule" ? after.rules : after.policies) ?? []) {
      const schema = item.target.schema ?? defaultNamespace;
      write(slot(kind, resolvedTableKey(item.target), item.name), item.comment, () => ({
        kind: kind === "rule" ? "RULE" : "POLICY",
        name: item.name,
        schema,
        table: item.target.name,
      }));
    }
  }
  for (const item of after.statistics ?? []) {
    write(slot("statistics", resolvedTableKey(item.identity)), item.comment, () => ({
      kind: "STATISTICS",
      name: item.name,
      schema: item.identity.schema ?? defaultNamespace,
    }));
  }
  for (const item of after.eventTriggers ?? []) {
    write(slot("eventTrigger", item.name), item.comment, () => ({
      kind: "EVENT TRIGGER",
      name: item.name,
    }));
  }
  for (const item of after.languages ?? []) {
    write(slot("language", item.name), item.comment, () => ({ kind: "LANGUAGE", name: item.name }));
  }
  for (const item of after.transforms ?? []) {
    write(slot("transform", JSON.stringify(item.type), item.language), item.comment, () => ({
      kind: "TRANSFORM",
      language: item.language,
      type: typeSyntax(item.type) as TypeName,
    }));
  }
  for (const item of after.accessMethods ?? []) {
    write(slot("accessMethod", item.name), item.comment, () => ({
      kind: "ACCESS METHOD",
      name: item.name,
    }));
  }
  for (const item of after.publications ?? []) {
    write(slot("publication", item.name), item.comment, () => ({
      kind: "PUBLICATION",
      name: item.name,
    }));
  }
  for (const item of after.subscriptions ?? []) {
    write(slot("subscription", item.name), item.comment, () => ({
      kind: "SUBSCRIPTION",
      name: item.name,
    }));
  }
  for (const item of after.conversions ?? []) {
    write(slot("conversion", resolvedTableKey(item.identity)), item.comment, () => ({
      kind: "CONVERSION",
      name: item.name,
      schema: item.identity.schema ?? defaultNamespace,
    }));
  }
  for (const item of after.operators ?? []) {
    write(
      slot(
        "operator",
        resolvedTableKey(item.identity),
        JSON.stringify(item.left ?? null),
        JSON.stringify(item.right),
      ),
      item.comment,
      () => ({
        kind: "OPERATOR",
        name: item.identity.name,
        schema: item.identity.schema ?? defaultNamespace,
        ...(item.left === undefined ? {} : { left: typeSyntax(item.left) as TypeName }),
        right: typeSyntax(item.right) as TypeName,
      }),
    );
  }
  for (const item of after.casts ?? []) {
    write(
      slot("cast", JSON.stringify(item.source), JSON.stringify(item.target)),
      item.comment,
      () => ({
        kind: "CAST",
        source: typeSyntax(item.source) as TypeName,
        target: typeSyntax(item.target) as TypeName,
      }),
    );
  }
  for (const item of after.textSearch ?? []) {
    write(
      slot(textSearchTargetKind[item.kind], resolvedTableKey(item.identity)),
      item.comment,
      () => ({
        kind: textSearchCommentKind[item.kind],
        name: item.identity.name,
        schema: item.identity.schema ?? defaultNamespace,
      }),
    );
  }
  for (const item of after.foreignData ?? []) {
    if (item.kind !== "userMapping") {
      write(slot(item.kind, item.name), item.comment, () => ({
        kind: item.kind === "server" ? "SERVER" : "FOREIGN DATA WRAPPER",
        name: item.name,
      }));
    }
  }
  for (const family of after.operatorFamilies ?? []) {
    const { method } = family;
    write(
      slot("operatorFamily", resolvedTableKey(family.identity), method),
      family.comment,
      () => ({
        kind: "OPERATOR FAMILY",
        method,
        name: family.identity.name,
        schema: family.identity.schema ?? defaultNamespace,
      }),
    );
    for (const item of family.classes ?? []) {
      write(slot("operatorClass", resolvedTableKey(item.identity), method), item.comment, () => ({
        kind: "OPERATOR CLASS",
        method,
        name: item.identity.name,
        schema: item.identity.schema ?? defaultNamespace,
      }));
    }
  }
  return operations;
};
