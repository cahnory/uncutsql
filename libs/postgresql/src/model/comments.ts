// Comments of ADR 0029 Decision 1: the object a `COMMENT ON` names, the folding of its text into
// the model, and the statements that write a model's comments back.
import { functionKey, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseEnum,
  DatabaseExtension,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseType,
  DatabaseView,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { CommentOn, CommentTarget } from "../codecs/comment.ts";
import { isCatalogTypeName, typeNames } from "../codecs/type-name.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { identitySequenceOf, namedConstraints } from "../migration/names.ts";
import { hasOwnIndex } from "./constraints.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { extensionByName, extensionFunctions, extensionType } from "./extensions/catalog.ts";
import { defaultExtension, extensionSchema } from "./extensions/declarations.ts";
import { functionModel, typeSyntax } from "./functions.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import { viewColumns } from "./triggers.ts";
import { isMaterialized, viewIndexesOption } from "./views.ts";

/** The objects of a schema document that a comment can name, as read so far. */
export interface CommentState {
  readonly enums: ReadonlyMap<string, DatabaseEnum>;
  readonly extensions: readonly DatabaseExtension[];
  readonly externalEnums: ReadonlyMap<string, DatabaseEnum>;
  readonly externalExtensions: readonly DatabaseExtension[];
  readonly externalFunctions: readonly DatabaseFunction[];
  readonly externalTables: readonly DatabaseTable[];
  readonly functions: ReadonlyMap<string, DatabaseFunction>;
  readonly indexes: ReadonlyMap<string, { readonly index: DatabaseIndex; readonly table: string }>;
  readonly namespaces: ReadonlyMap<string, DatabaseNamespace>;
  /** Every schema the whole document creates, with the predefined ones. */
  readonly schemas: ReadonlySet<string>;
  readonly sequences: ReadonlyMap<string, DatabaseSequence>;
  readonly tables: ReadonlyMap<string, DatabaseTable>;
  /** By `JSON.stringify([target table key, name])`. */
  readonly triggers: ReadonlyMap<string, DatabaseTrigger>;
  /** The composite and shell types, by table key. */
  readonly types: ReadonlyMap<string, DatabaseType>;
  readonly views: ReadonlyMap<string, DatabaseView>;
}

/** The comment slot a target names, or why it names none. `label` is the target as messages write it. */
export type CommentResolution =
  | { readonly label: string; readonly slot: string }
  | { readonly code: string; readonly label: string; readonly message: string };

/** Whether a failed resolution means that no declaration was found. */
export const isUndeclared = (resolution: CommentResolution): boolean =>
  "code" in resolution && resolution.code.startsWith("Undeclared");

/** The comment slot of an object: its kind, then its key and, for a member, its name. */
export const slotOf = (...parts: readonly string[]): string => JSON.stringify(parts);

/** Names PostgreSQL also reads as built-in types, beyond the catalog and canonical spellings. */
const typeAliases: readonly string[] = ["char", "decimal", "int", "varchar"];

const isBuiltinType = (name: string): boolean =>
  isCatalogTypeName(name) ||
  (typeNames as readonly string[]).includes(name) ||
  typeAliases.includes(name);

const primaryOrUnique = (table: DatabaseTable, name: string) =>
  namedConstraints(table).some((item) => item.name === name && hasOwnIndex(item.kind));

type RelationKind =
  | "a materialized view"
  | "a sequence"
  | "a table"
  | "a view"
  | "an identity sequence"
  | "an index"
  | "the index of a constraint";

/** What the relation name `identity` stands for, implicit relations included. */
const relationKind = (identity: TableIdentity, state: CommentState): RelationKind | undefined => {
  const key = tableKey(identity);
  if (state.tables.has(key)) {
    return "a table";
  }
  const view = state.views.get(key);
  if (view !== undefined) {
    return isMaterialized(view) ? "a materialized view" : "a view";
  }
  if (state.sequences.has(key)) {
    return "a sequence";
  }
  if (state.indexes.has(key)) {
    return "an index";
  }
  for (const table of state.tables.values()) {
    if (table.identity.schema !== identity.schema) {
      continue;
    }
    if (primaryOrUnique(table, identity.name)) {
      return "the index of a constraint";
    }
    if (identitySequenceOf([table], key) !== undefined) {
      return "an identity sequence";
    }
  }
  return undefined;
};

const qualified = (name: string, schema: string | undefined): string =>
  `${schema ?? defaultNamespace}.${name}`;

/** The `signature` of a function target: argument names and modes do not take part (ADR 0023). */
const targetFunction = (target: Extract<CommentTarget, { readonly kind: "FUNCTION" }>) =>
  functionModel({
    _tag: "CreateFunction",
    arguments: target.arguments.map(({ type }) => ({ type: type as TypeName })),
    name: target.name,
    options: [],
    orReplace: false,
    ...(target.schema === undefined ? {} : { schema: target.schema }),
  });

/** The object `target` names in `state` (ADR 0029 Decision 1, "Folding" and "Diagnostics"). */
export const resolveComment = (target: CommentTarget, state: CommentState): CommentResolution => {
  let label: string;
  const found = (...parts: readonly string[]): CommentResolution => ({
    label,
    slot: slotOf(...parts),
  });
  const fail = (code: string, reason: string): CommentResolution => ({
    code,
    label,
    message: `COMMENT ON ${target.kind} ${label}: ${reason}`,
  });
  const invalid = (reason: string) => fail("InvalidCommentTarget", reason);
  const external = (what: string) =>
    fail(
      "ExternalObjectComment",
      `${what}; its comment belongs to the tool that owns it, so remove the statement`,
    );
  const unmanaged = (schema: string) =>
    external(`schema ${schema} is unmanaged: no CREATE SCHEMA declares it`);
  const extensionOwned = (extension: string) =>
    fail(
      "ExtensionObjectComment",
      `it belongs to extension ${extension}, and its comment would be lost when the extension is created again`,
    );
  const declaresExtension = (extension: string, schema: string) =>
    [...state.extensions, ...state.externalExtensions].some(
      (item) => item.name === extension && extensionSchema(item) === schema,
    );
  /** Why no managed relation has the name: external, in an unmanaged schema or undeclared. */
  const missing = (identity: TableIdentity, code: string, creator: string) => {
    const key = tableKey(identity);
    if (state.externalTables.some((table) => tableKey(table.identity) === key)) {
      return external(`${identity.schema}.${identity.name} is external`);
    }
    return state.schemas.has(identity.schema!)
      ? fail(code, `no earlier ${creator} declares ${identity.schema}.${identity.name}`)
      : unmanaged(identity.schema!);
  };

  switch (target.kind) {
    case "SCHEMA": {
      label = target.name;
      if (state.namespaces.has(target.name)) {
        return found("namespace", target.name);
      }
      const holdsExternals = [
        ...state.externalTables,
        ...state.externalFunctions,
        ...state.externalEnums.values(),
        ...state.externalExtensions.map((item) => ({ identity: { schema: item.schema } })),
      ].some((item) => item.identity.schema === target.name);
      return holdsExternals && !state.schemas.has(target.name)
        ? unmanaged(target.name)
        : fail("UndeclaredNamespace", `no earlier CREATE SCHEMA declares ${target.name}`);
    }
    case "EXTENSION": {
      label = target.name;
      if (state.extensions.some((item) => item.name === target.name)) {
        return found("extension", target.name);
      }
      return state.externalExtensions.some((item) => item.name === target.name)
        ? external(`extension ${target.name} is external`)
        : fail("UndeclaredExtension", `no earlier CREATE EXTENSION declares ${target.name}`);
    }
    case "TYPE": {
      const identity = relationIdentity(target.schema, target.name);
      const key = tableKey(identity);
      label = qualified(target.name, target.schema);
      if (
        (target.schema === undefined || target.schema === "pg_catalog") &&
        isBuiltinType(target.name)
      ) {
        return invalid(`${target.name} is a built-in type, which no schema file declares`);
      }
      if (state.enums.has(key)) {
        return found("enum", key);
      }
      if (state.types.has(key)) {
        return found("type", key);
      }
      if (state.externalEnums.has(key)) {
        return external(`type ${label} is external`);
      }
      const provided = extensionType(target.name);
      if (provided !== undefined && declaresExtension(provided.extension.name, identity.schema!)) {
        return extensionOwned(provided.extension.name);
      }
      const kind = relationKind(identity, state);
      if (kind !== undefined) {
        return invalid(`${label} is ${kind}, not an enum type`);
      }
      return state.schemas.has(identity.schema!)
        ? fail("UndeclaredType", `no earlier CREATE TYPE declares ${label}`)
        : unmanaged(identity.schema!);
    }
    case "FUNCTION": {
      const { function: wanted } = targetFunction(target);
      const key = functionKey(wanted);
      const { schema } = wanted.identity;
      const types = wanted.signature.map((type) => dataTypeLabel(type as unknown as DataType));
      label = `${schema}.${wanted.name}(${types.join(", ")})`;
      if (state.functions.has(key)) {
        return found("function", key);
      }
      if (state.externalFunctions.some((item) => functionKey(item) === key)) {
        return external(`function ${label} is external`);
      }
      const provided = extensionFunctions(target.name).find(({ extension }) =>
        declaresExtension(extension.name, schema!),
      );
      if (provided !== undefined) {
        return extensionOwned(provided.extension.name);
      }
      return state.schemas.has(schema!)
        ? fail("UndeclaredFunction", `no earlier CREATE FUNCTION declares ${label}`)
        : unmanaged(schema!);
    }
    case "COLUMN": {
      const identity = relationIdentity(target.schema, target.table);
      const key = tableKey(identity);
      const relation = qualified(target.table, target.schema);
      label = `${relation}.${target.column}`;
      const table = state.tables.get(key);
      if (table !== undefined) {
        return table.columns.some((column) => column.name === target.column)
          ? found("column", key, target.column)
          : fail("UndeclaredColumn", `${relation} does not declare column ${target.column}`);
      }
      const view = state.views.get(key);
      if (view !== undefined) {
        // A view whose output names the declaration does not state accepts any column.
        return (viewColumns(view)?.has(target.column) ?? true)
          ? found("viewColumn", key, target.column)
          : fail("UndeclaredColumn", `${relation} has no output column ${target.column}`);
      }
      const kind = relationKind(identity, state);
      return kind === undefined
        ? missing(identity, "UndeclaredTable", "CREATE TABLE or CREATE VIEW")
        : invalid(`${relation} is ${kind}, which has no columns to comment on`);
    }
    case "CONSTRAINT":
    case "TRIGGER": {
      const identity = relationIdentity(target.schema, target.table);
      const key = tableKey(identity);
      const relation = qualified(target.table, target.schema);
      label = `${target.name} ON ${relation}`;
      const table = state.tables.get(key);
      const view = state.views.get(key);
      const accepted =
        table !== undefined ||
        (target.kind === "TRIGGER" && view !== undefined && !isMaterialized(view));
      if (!accepted) {
        const kind = relationKind(identity, state);
        return kind === undefined
          ? missing(identity, "UndeclaredTable", "CREATE TABLE")
          : invalid(
              `${relation} is ${kind}, which has no ${target.kind === "TRIGGER" ? "triggers" : "constraints"}`,
            );
      }
      const trigger = state.triggers.get(JSON.stringify([key, target.name]));
      if (target.kind === "TRIGGER") {
        return trigger === undefined
          ? fail(
              "UndeclaredCommentTarget",
              `no earlier CREATE TRIGGER declares ${target.name} on ${relation}`,
            )
          : found("trigger", key, target.name);
      }
      const named = namedConstraints(table!).filter((item) => item.name === target.name);
      const commentable = named.filter((item) => item.kind !== "NotNull");
      if (commentable.length > 1) {
        return invalid(
          `${commentable.length} constraints of ${relation} have the name ${target.name}; name them explicitly`,
        );
      }
      if (commentable.length === 1) {
        return found("constraint", key, target.name);
      }
      if (named.length) {
        return invalid(
          `${target.name} is a NOT NULL constraint, whose comment is not supported yet`,
        );
      }
      if (
        (trigger?.definition as { readonly constraint?: unknown } | undefined)?.constraint !==
        undefined
      ) {
        return invalid(`${target.name} is a constraint trigger; comment on the trigger`);
      }
      return fail(
        "UndeclaredCommentTarget",
        `no earlier declaration gives ${relation} a constraint ${target.name}`,
      );
    }
    default: {
      const identity = relationIdentity(target.schema, target.name);
      const key = tableKey(identity);
      label = qualified(target.name, target.schema);
      const kind = relationKind(identity, state);
      const expected = {
        INDEX: ["an index", "index", "UndeclaredCommentTarget", "CREATE INDEX"],
        "MATERIALIZED VIEW": [
          "a materialized view",
          "view",
          "UndeclaredTable",
          "CREATE MATERIALIZED VIEW",
        ],
        SEQUENCE: ["a sequence", "sequence", "UndeclaredCommentTarget", "CREATE SEQUENCE"],
        TABLE: ["a table", "table", "UndeclaredTable", "CREATE TABLE"],
        VIEW: ["a view", "view", "UndeclaredTable", "CREATE VIEW"],
      } as const;
      const [wanted, slot, code, creator] = expected[target.kind];
      if (kind === undefined) {
        return missing(identity, code, creator);
      }
      if (kind === wanted) {
        return found(slot, key);
      }
      if (target.kind === "INDEX" && kind === "the index of a constraint") {
        return invalid(
          `${target.name} is the index of constraint ${target.name}; comment on the constraint`,
        );
      }
      if (target.kind === "SEQUENCE" && kind === "an identity sequence") {
        return invalid(`${label} is the internal sequence of an identity column`);
      }
      return invalid(`${label} is ${kind}, not ${wanted}`);
    }
  }
};

/** The problems of the argument types of a function target. */
export const commentTypeProblems = (target: CommentTarget) =>
  target.kind === "FUNCTION" ? targetFunction(target).problems : [];

/** The comment a new cluster gives `public`. */
const publicComment = "standard public schema";

/** The comment `plpgsql` has in every database. */
const plpgsqlComment = "PL/pgSQL procedural language";

/**
 * The comment a schema or extension has without any `COMMENT ON`: that of `public`, or the one
 * `CREATE EXTENSION` gives (ADR 0029 Decision 1, "Default comments").
 */
export const defaultComment = (
  kind: "extension" | "namespace",
  name: string,
): string | undefined =>
  kind === "extension"
    ? name === defaultExtension.name
      ? plpgsqlComment
      : extensionByName(name)?.comment
    : name === defaultNamespace
      ? publicComment
      : undefined;

const isDefaultComment = (kind: "extension" | "namespace", name: string, text: unknown): boolean =>
  text !== undefined && text === defaultComment(kind, name);

/** `database` without the comments that equal a default one, which the model does not hold. */
export const withoutDefaultComments = (database: DatabaseSchema): DatabaseSchema => {
  const strip = <T extends { readonly comment?: string; readonly name: string }>(
    kind: "extension" | "namespace",
    items: readonly T[],
  ): readonly T[] =>
    items.map((item) => {
      if (!isDefaultComment(kind, item.name, item.comment)) {
        return item;
      }
      const { comment: _, ...rest } = item;
      return rest as unknown as T;
    });
  return {
    ...database,
    ...(Array.isArray(database.namespaces)
      ? { namespaces: strip("namespace", database.namespaces) }
      : {}),
    ...(Array.isArray(database.extensions)
      ? { extensions: strip("extension", database.extensions) }
      : {}),
  };
};

/**
 * `database` with the comment of every slot of `comments` set on its object. A default comment
 * folds to none.
 */
export const applyComments = (
  database: DatabaseSchema,
  comments: ReadonlyMap<string, string>,
): DatabaseSchema => {
  if (!comments.size) {
    return database;
  }
  const set = <T extends object>(item: T, ...slot: readonly string[]): T => {
    const comment = comments.get(slotOf(...slot));
    return comment === undefined ? item : { ...item, comment };
  };
  const identified = <T extends { readonly identity: TableIdentity }>(
    kind: string,
    items: readonly T[],
  ) => items.map((item) => set(item, kind, tableKey(item.identity)));
  const table = (item: DatabaseTable): DatabaseTable => {
    const key = tableKey(item.identity);
    const names = new Map(
      namedConstraints(item).flatMap(({ constraint, name }) =>
        constraint === undefined ? [] : [[constraint, name] as const],
      ),
    );
    const constraint = (value: Constraint) => {
      const name = names.get(value);
      return name === undefined ? value : set(value, "constraint", key, name);
    };
    return set(
      {
        ...item,
        columns: item.columns.map((column) =>
          set(
            { ...column, constraints: column.constraints.map(constraint) },
            "column",
            key,
            column.name,
          ),
        ),
        constraints: item.constraints.map(constraint),
        ...(item.indexes === undefined
          ? {}
          : {
              indexes: item.indexes.map((index) =>
                set(index, "index", tableKey(relationIdentity(item.identity.schema, index.name))),
              ),
            }),
      },
      "table",
      key,
    );
  };
  const view = (item: DatabaseView): DatabaseView => {
    const key = tableKey(item.identity);
    const columns = [...comments].flatMap(([slot, text]) => {
      const [kind, owner, column] = JSON.parse(slot) as readonly string[];
      return kind === "viewColumn" && owner === key ? [[column!, text] as const] : [];
    });
    const commented = columns.length
      ? { ...item, columnComments: Object.fromEntries(columns) }
      : item;
    // The comments of the indexes of a materialized view are in its `postgresql:indexes` option.
    const listed = item.options?.[viewIndexesOption];
    return set(
      Array.isArray(listed)
        ? {
            ...commented,
            options: {
              ...item.options,
              [viewIndexesOption]: (listed as unknown as readonly DatabaseIndex[]).map((index) =>
                set(index, "index", tableKey(relationIdentity(item.identity.schema, index.name))),
              ) as unknown as SchemaValue,
            },
          }
        : commented,
      "view",
      key,
    );
  };
  return withoutDefaultComments({
    ...database,
    namespaces: database.namespaces!.map((item) => set(item, "namespace", item.name)),
    tables: database.tables.map(table),
    ...(database.enums ? { enums: identified("enum", database.enums) } : {}),
    ...(database.types ? { types: identified("type", database.types) } : {}),
    ...(database.sequences ? { sequences: identified("sequence", database.sequences) } : {}),
    ...(database.functions
      ? { functions: database.functions.map((item) => set(item, "function", functionKey(item))) }
      : {}),
    ...(database.views ? { views: database.views.map(view) } : {}),
    ...(database.triggers
      ? {
          triggers: database.triggers.map((item) =>
            set(item, "trigger", tableKey(item.target), item.name),
          ),
        }
      : {}),
    ...(database.extensions
      ? { extensions: database.extensions.map((item) => set(item, "extension", item.name)) }
      : {}),
  });
};

// From the model back to the AST.

/** The `COMMENT ON` of an object, or none without a comment. */
export const commentStatements = (
  comment: string | undefined,
  target: () => CommentTarget,
): readonly CommentOn[] =>
  comment === undefined ? [] : [{ _tag: "CommentOn", target: target(), text: comment }];

/** The comments of a table's own parts: the table, its columns, then its constraints. */
export const tableComments = (table: DatabaseTable): readonly CommentOn[] => {
  const schema = table.identity.schema!;
  return [
    ...commentStatements(table.comment, () => ({ kind: "TABLE", name: table.name, schema })),
    ...table.columns.flatMap((column) =>
      commentStatements(column.comment, () => ({
        column: column.name,
        kind: "COLUMN",
        schema,
        table: table.name,
      })),
    ),
    // A comment on any other constraint is not written, so the model is refused as not read back.
    ...namedConstraints(table).flatMap(({ constraint, kind, name }) =>
      kind === "NotNull"
        ? []
        : commentStatements(constraint?.comment, () => ({
            kind: "CONSTRAINT",
            name,
            schema,
            table: table.name,
          })),
    ),
  ];
};

/** The comments of a view and of its columns, in output order where the declaration states it. */
export const viewComments = (view: DatabaseView): readonly CommentOn[] => {
  const schema = view.identity.schema!;
  const comments = view.columnComments ?? {};
  const output = [...(viewColumns(view) ?? view.columns ?? [])];
  const position = (column: string) => {
    const at = output.indexOf(column);
    return at < 0 ? output.length : at;
  };
  const columns = Object.keys(comments)
    .sort(compareCodePoints)
    .sort((left, right) => position(left) - position(right));
  return [
    ...commentStatements(view.comment, () => ({
      kind: isMaterialized(view) ? "MATERIALIZED VIEW" : "VIEW",
      name: view.name,
      schema,
    })),
    ...columns.flatMap((column) =>
      commentStatements(comments[column], () => ({
        column,
        kind: "COLUMN",
        schema,
        table: view.name,
      })),
    ),
  ];
};

/** The comment of a function, which its signature types name. */
export const functionComments = (fn: DatabaseFunction): readonly CommentOn[] =>
  commentStatements(fn.comment, () => ({
    // `functionSyntax` has refused the types that cannot be written.
    arguments: fn.signature.map((value) => ({ type: typeSyntax(value) as TypeName })),
    kind: "FUNCTION",
    name: fn.name,
    schema: fn.identity.schema!,
  }));
