import { Data, Effect } from "effect";

import type { DatabaseSchema } from "./model.ts";

export class SchemaModelError extends Data.TaggedError("SchemaModelError")<{
  readonly message: string;
  readonly path: string;
}> {}

type RecordValue = Record<string, unknown>;
const fail = (path: string, expected: string): never => {
  throw new SchemaModelError({ message: `${path}: expected ${expected}`, path });
};
const record = (value: unknown, path: string): RecordValue => {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    return fail(path, "an object");
  }
  return value as RecordValue;
};
const fields = (value: RecordValue, allowed: readonly string[], path: string) => {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key)) {
      fail(`${path}.${String(key)}`, "a recognized field");
    }
  }
};
const text = (value: unknown, path: string) => {
  if (typeof value !== "string") {
    fail(path, "a string");
  }
};
const array = (value: unknown, path: string, visit: (item: unknown, path: string) => void) => {
  if (!Array.isArray(value)) {
    return fail(path, "an array");
  }
  for (const [index, item] of value.entries()) {
    visit(item, `${path}[${index}]`);
  }
};
const semanticValue = (value: unknown, path: string, ancestors = new Set<object>()): void => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  if (typeof value !== "object") {
    return fail(path, "a serializable schema value");
  }
  if (ancestors.has(value)) {
    return fail(path, "an acyclic schema value");
  }
  ancestors.add(value);
  if (Array.isArray(value)) {
    array(value, path, (item, at) => semanticValue(item, at, ancestors));
  } else {
    for (const key of Reflect.ownKeys(record(value, path))) {
      if (typeof key !== "string") {
        return fail(path, "string property keys");
      }
      semanticValue((value as RecordValue)[key], `${path}.${key}`, ancestors);
    }
  }
  ancestors.delete(value);
};
const properties = (value: unknown, path: string) => {
  record(value, path);
  semanticValue(value, path);
};
const commentText = (value: unknown, path: string) => {
  if (typeof value !== "string" || value === "") {
    fail(path, "a non-empty string");
  }
};
const comment = (item: RecordValue, path: string) => {
  if (Object.hasOwn(item, "comment")) {
    commentText(item.comment, `${path}.comment`);
  }
};
const constraint = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["kind", "properties", "comment"], path);
  comment(item, path);
  text(item.kind, `${path}.kind`);
  properties(item.properties, `${path}.properties`);
};
const column = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["key", "name", "dataType", "constraints", "comment"], path);
  comment(item, path);
  text(item.key, `${path}.key`);
  text(item.name, `${path}.name`);
  semanticValue(item.dataType, `${path}.dataType`);
  array(item.constraints, `${path}.constraints`, constraint);
};
const index = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["key", "name", "unique", "terms", "where", "options", "comment"], path);
  comment(item, path);
  text(item.key, `${path}.key`);
  text(item.name, `${path}.name`);
  if (Object.hasOwn(item, "options")) {
    properties(item.options, `${path}.options`);
  }
  if (typeof item.unique !== "boolean") {
    fail(`${path}.unique`, "a boolean");
  }
  array(item.terms, `${path}.terms`, semanticValue);
  semanticValue(item.where, `${path}.where`);
};
const identity = (value: unknown, path: string) => {
  const identity = record(value, path);
  fields(identity, ["catalog", "schema", "name"], path);
  text(identity.name, `${path}.name`);
  for (const key of ["catalog", "schema"]) {
    if (Object.hasOwn(identity, key)) {
      text(identity[key], `${path}.${key}`);
    }
  }
};
const trigger = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["identity", "name", "scope", "target", "definition", "comment"], path);
  comment(item, path);
  identity(item.identity, `${path}.identity`);
  text(item.name, `${path}.name`);
  if (Object.hasOwn(item, "scope") && item.scope !== "target") {
    fail(`${path}.scope`, '"target"');
  }
  identity(item.target, `${path}.target`);
  semanticValue(item.definition, `${path}.definition`);
};
const sequence = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["identity", "name", "definition", "owner", "comment"], path);
  comment(item, path);
  identity(item.identity, `${path}.identity`);
  text(item.name, `${path}.name`);
  properties(item.definition, `${path}.definition`);
  if (Object.hasOwn(item, "owner")) {
    const owner = record(item.owner, `${path}.owner`);
    fields(owner, ["column", "table"], `${path}.owner`);
    text(owner.column, `${path}.owner.column`);
    identity(owner.table, `${path}.owner.table`);
  }
};
const databaseFunction = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["identity", "name", "signature", "definition", "comment"], path);
  comment(item, path);
  identity(item.identity, `${path}.identity`);
  text(item.name, `${path}.name`);
  array(item.signature, `${path}.signature`, semanticValue);
  properties(item.definition, `${path}.definition`);
};
const view = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(
    item,
    ["identity", "name", "columns", "query", "options", "comment", "columnComments"],
    path,
  );
  comment(item, path);
  if (Object.hasOwn(item, "columnComments")) {
    const columns = record(item.columnComments, `${path}.columnComments`);
    for (const key of Reflect.ownKeys(columns)) {
      if (typeof key !== "string") {
        fail(`${path}.columnComments`, "string property keys");
      } else {
        commentText(columns[key], `${path}.columnComments.${key}`);
      }
    }
  }
  identity(item.identity, `${path}.identity`);
  text(item.name, `${path}.name`);
  if (Object.hasOwn(item, "columns")) {
    array(item.columns, `${path}.columns`, text);
  }
  if (Object.hasOwn(item, "options")) {
    properties(item.options, `${path}.options`);
  }
  semanticValue(item.query, `${path}.query`);
};
const namespace = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["identity", "name", "options", "comment"], path);
  comment(item, path);
  const identity = record(item.identity, `${path}.identity`);
  fields(identity, ["catalog", "name"], `${path}.identity`);
  text(identity.name, `${path}.identity.name`);
  if (Object.hasOwn(identity, "catalog")) {
    text(identity.catalog, `${path}.identity.catalog`);
  }
  text(item.name, `${path}.name`);
  properties(item.options, `${path}.options`);
};
const table = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(
    item,
    ["identity", "name", "columns", "constraints", "options", "indexes", "comment"],
    path,
  );
  comment(item, path);
  identity(item.identity, `${path}.identity`);
  text(item.name, `${path}.name`);
  array(item.columns, `${path}.columns`, column);
  if (Object.hasOwn(item, "indexes")) {
    array(item.indexes, `${path}.indexes`, index);
  }
  array(item.constraints, `${path}.constraints`, constraint);
  properties(item.options, `${path}.options`);
};

const extension = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["name", "schema", "version", "comment"], path);
  comment(item, path);
  text(item.name, `${path}.name`);
  for (const key of ["schema", "version"]) {
    if (Object.hasOwn(item, key)) {
      text(item[key], `${path}.${key}`);
    }
  }
};

const databaseEnum = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["identity", "name", "values", "comment"], path);
  comment(item, path);
  identity(item.identity, `${path}.identity`);
  text(item.name, `${path}.name`);
  const labels = new Set<unknown>();
  array(item.values, `${path}.values`, (label, at) => {
    text(label, at);
    if (labels.has(label)) {
      fail(at, "a distinct label");
    }
    labels.add(label);
  });
};

const externals = (value: unknown, path: string) => {
  const item = record(value, path);
  fields(item, ["enums", "extensions", "functions", "tables"], path);
  if (Object.hasOwn(item, "enums")) {
    array(item.enums, `${path}.enums`, databaseEnum);
  }
  if (Object.hasOwn(item, "extensions")) {
    array(item.extensions, `${path}.extensions`, extension);
  }
  if (Object.hasOwn(item, "functions")) {
    array(item.functions, `${path}.functions`, databaseFunction);
  }
  if (Object.hasOwn(item, "tables")) {
    array(item.tables, `${path}.tables`, table);
  }
};

/** Validate external/JSON-restored models before core or a dialect consumes them. */
export const decodeDatabaseSchema = (
  value: unknown,
): Effect.Effect<DatabaseSchema, SchemaModelError> =>
  Effect.try({
    catch: (cause) =>
      cause instanceof SchemaModelError
        ? cause
        : new SchemaModelError({ message: "Invalid database model", path: "$database" }),
    try: () => {
      const database = record(value, "$database");
      fields(
        database,
        [
          "namespaces",
          "tables",
          "views",
          "triggers",
          "sequences",
          "functions",
          "externals",
          "extensions",
          "enums",
        ],
        "$database",
      );
      if (Object.hasOwn(database, "enums")) {
        array(database.enums, "$database.enums", databaseEnum);
      }
      if (Object.hasOwn(database, "extensions")) {
        array(database.extensions, "$database.extensions", extension);
      }
      if (Object.hasOwn(database, "externals")) {
        externals(database.externals, "$database.externals");
      }
      if (Object.hasOwn(database, "functions")) {
        array(database.functions, "$database.functions", databaseFunction);
      }
      if (Object.hasOwn(database, "namespaces")) {
        array(database.namespaces, "$database.namespaces", namespace);
      }
      array(database.tables, "$database.tables", table);
      if (Object.hasOwn(database, "views")) {
        array(database.views, "$database.views", view);
      }
      if (Object.hasOwn(database, "triggers")) {
        array(database.triggers, "$database.triggers", trigger);
      }
      if (Object.hasOwn(database, "sequences")) {
        array(database.sequences, "$database.sequences", sequence);
      }
      return value as DatabaseSchema;
    },
  });
