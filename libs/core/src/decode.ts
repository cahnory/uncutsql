import { Data, Effect, Result } from "effect";

import type { DatabaseSchema } from "./model.ts";

export class SchemaModelError extends Data.TaggedError("SchemaModelError")<{
  readonly message: string;
  readonly path: string;
}> {}

type RecordValue = Record<string, unknown>;
type Check = Result.Result<void, SchemaModelError>;
const ok: Check = Result.succeed(undefined);
const fail = (path: string, expected: string) =>
  Result.fail(new SchemaModelError({ message: `${path}: expected ${expected}`, path }));
const record = (value: unknown, path: string): Result.Result<RecordValue, SchemaModelError> =>
  value === null ||
  typeof value !== "object" ||
  Array.isArray(value) ||
  ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    ? fail(path, "an object")
    : Result.succeed(value as RecordValue);
const fields = (value: RecordValue, allowed: readonly string[], path: string): Check => {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key)) {
      return fail(`${path}.${String(key)}`, "a recognized field");
    }
  }
  return ok;
};
const text = (value: unknown, path: string): Check =>
  typeof value === "string" ? ok : fail(path, "a string");
const array = (
  value: unknown,
  path: string,
  visit: (item: unknown, path: string) => Check,
): Check =>
  Result.gen(function* () {
    if (!Array.isArray(value)) {
      return yield* fail(path, "an array");
    }
    for (const [index, item] of value.entries()) {
      yield* visit(item, `${path}[${index}]`);
    }
  });
const semanticValue = (value: unknown, path: string, ancestors = new Set<object>()): Check =>
  Result.gen(function* () {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      return;
    }
    if (typeof value !== "object") {
      return yield* fail(path, "a serializable schema value");
    }
    if (ancestors.has(value)) {
      return yield* fail(path, "an acyclic schema value");
    }
    ancestors.add(value);
    if (Array.isArray(value)) {
      yield* array(value, path, (item, at) => semanticValue(item, at, ancestors));
    } else {
      for (const key of Reflect.ownKeys(yield* record(value, path))) {
        if (typeof key !== "string") {
          return yield* fail(path, "string property keys");
        }
        yield* semanticValue((value as RecordValue)[key], `${path}.${key}`, ancestors);
      }
    }
    ancestors.delete(value);
  });
const properties = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    yield* record(value, path);
    yield* semanticValue(value, path);
  });
const commentText = (value: unknown, path: string): Check =>
  typeof value !== "string" || value === "" ? fail(path, "a non-empty string") : ok;
const comment = (item: RecordValue, path: string): Check =>
  Object.hasOwn(item, "comment") ? commentText(item.comment, `${path}.comment`) : ok;
const constraint = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["kind", "properties", "comment"], path);
    yield* comment(item, path);
    yield* text(item.kind, `${path}.kind`);
    yield* properties(item.properties, `${path}.properties`);
  });
const column = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["key", "name", "dataType", "constraints", "comment"], path);
    yield* comment(item, path);
    yield* text(item.key, `${path}.key`);
    yield* text(item.name, `${path}.name`);
    yield* semanticValue(item.dataType, `${path}.dataType`);
    yield* array(item.constraints, `${path}.constraints`, constraint);
  });
const index = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["key", "name", "unique", "terms", "where", "options", "comment"], path);
    yield* comment(item, path);
    yield* text(item.key, `${path}.key`);
    yield* text(item.name, `${path}.name`);
    if (Object.hasOwn(item, "options")) {
      yield* properties(item.options, `${path}.options`);
    }
    if (typeof item.unique !== "boolean") {
      yield* fail(`${path}.unique`, "a boolean");
    }
    yield* array(item.terms, `${path}.terms`, semanticValue);
    yield* semanticValue(item.where, `${path}.where`);
  });
const identity = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const identity = yield* record(value, path);
    yield* fields(identity, ["catalog", "schema", "name"], path);
    yield* text(identity.name, `${path}.name`);
    for (const key of ["catalog", "schema"]) {
      if (Object.hasOwn(identity, key)) {
        yield* text(identity[key], `${path}.${key}`);
      }
    }
  });
const trigger = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "name", "scope", "target", "definition", "comment"], path);
    yield* comment(item, path);
    yield* identity(item.identity, `${path}.identity`);
    yield* text(item.name, `${path}.name`);
    if (Object.hasOwn(item, "scope") && item.scope !== "target") {
      yield* fail(`${path}.scope`, '"target"');
    }
    yield* identity(item.target, `${path}.target`);
    yield* semanticValue(item.definition, `${path}.definition`);
  });
const sequence = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "name", "definition", "owner", "comment"], path);
    yield* comment(item, path);
    yield* identity(item.identity, `${path}.identity`);
    yield* text(item.name, `${path}.name`);
    yield* properties(item.definition, `${path}.definition`);
    if (Object.hasOwn(item, "owner")) {
      const owner = yield* record(item.owner, `${path}.owner`);
      yield* fields(owner, ["column", "table"], `${path}.owner`);
      yield* text(owner.column, `${path}.owner.column`);
      yield* identity(owner.table, `${path}.owner.table`);
    }
  });
const definitionObject =
  (kinds?: readonly string[]) =>
  (value: unknown, path: string): Check =>
    Result.gen(function* () {
      const item = yield* record(value, path);
      yield* fields(
        item,
        ["identity", "name", "definition", "comment", ...(kinds ? ["kind"] : [])],
        path,
      );
      yield* comment(item, path);
      yield* identity(item.identity, `${path}.identity`);
      yield* text(item.name, `${path}.name`);
      yield* properties(item.definition, `${path}.definition`);
      if (kinds && !kinds.includes(item.kind as string)) {
        yield* fail(`${path}.kind`, kinds.map((kind) => JSON.stringify(kind)).join(" or "));
      }
    });
const databaseType = definitionObject(["base", "composite", "range", "shell"]);
const databaseDomain = definitionObject();
const databaseCollation = definitionObject();
const databaseConversion = definitionObject();
const databaseFunction = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "name", "signature", "definition", "comment"], path);
    yield* comment(item, path);
    yield* identity(item.identity, `${path}.identity`);
    yield* text(item.name, `${path}.name`);
    yield* array(item.signature, `${path}.signature`, semanticValue);
    yield* properties(item.definition, `${path}.definition`);
  });
const view = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(
      item,
      ["identity", "name", "columns", "query", "options", "comment", "columnComments"],
      path,
    );
    yield* comment(item, path);
    if (Object.hasOwn(item, "columnComments")) {
      const columns = yield* record(item.columnComments, `${path}.columnComments`);
      for (const key of Reflect.ownKeys(columns)) {
        if (typeof key !== "string") {
          yield* fail(`${path}.columnComments`, "string property keys");
        } else {
          yield* commentText(columns[key], `${path}.columnComments.${key}`);
        }
      }
    }
    yield* identity(item.identity, `${path}.identity`);
    yield* text(item.name, `${path}.name`);
    if (Object.hasOwn(item, "columns")) {
      yield* array(item.columns, `${path}.columns`, text);
    }
    if (Object.hasOwn(item, "options")) {
      yield* properties(item.options, `${path}.options`);
    }
    yield* semanticValue(item.query, `${path}.query`);
  });
const namespaceIdentity = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const identity = yield* record(value, path);
    yield* fields(identity, ["catalog", "name"], path);
    yield* text(identity.name, `${path}.name`);
    if (Object.hasOwn(identity, "catalog")) {
      yield* text(identity.catalog, `${path}.catalog`);
    }
  });
const namespace = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "name", "options", "comment"], path);
    yield* comment(item, path);
    yield* namespaceIdentity(item.identity, `${path}.identity`);
    yield* text(item.name, `${path}.name`);
    yield* properties(item.options, `${path}.options`);
  });
const table = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(
      item,
      ["identity", "name", "columns", "constraints", "options", "indexes", "comment"],
      path,
    );
    yield* comment(item, path);
    yield* identity(item.identity, `${path}.identity`);
    yield* text(item.name, `${path}.name`);
    yield* array(item.columns, `${path}.columns`, column);
    if (Object.hasOwn(item, "indexes")) {
      yield* array(item.indexes, `${path}.indexes`, index);
    }
    yield* array(item.constraints, `${path}.constraints`, constraint);
    yield* properties(item.options, `${path}.options`);
  });

const extension = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["name", "schema", "version", "comment"], path);
    yield* comment(item, path);
    yield* text(item.name, `${path}.name`);
    for (const key of ["schema", "version"]) {
      if (Object.hasOwn(item, key)) {
        yield* text(item[key], `${path}.${key}`);
      }
    }
  });

const eventTrigger = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["name", "definition", "comment"], path);
    yield* comment(item, path);
    yield* text(item.name, `${path}.name`);
    yield* semanticValue(item.definition, `${path}.definition`);
  });

/** A named object whose definition is properties: languages, publications and subscriptions. */
const namedProperties = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["name", "definition", "comment"], path);
    yield* comment(item, path);
    yield* text(item.name, `${path}.name`);
    yield* properties(item.definition, `${path}.definition`);
  });

/** Comment targets whose only key is the identity of a table-level object (`CommentTarget`). */
const identityTargetKinds = [
  "domain",
  "enum",
  "sequence",
  "table",
  "type",
  "view",
  "conversion",
  "statistics",
  "textSearchConfiguration",
  "textSearchDictionary",
  "textSearchParser",
  "textSearchTemplate",
];
/** Comment targets whose only key is a name. */
const nameTargetKinds = [
  "eventTrigger",
  "accessMethod",
  "language",
  "publication",
  "subscription",
  "foreignDataWrapper",
  "server",
  "extension",
];

/** A `CommentTarget`, checked per kind: each kind's keys are exactly those of its variant. */
const commentTarget = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* text(item.kind, `${path}.kind`);
    const kind = item.kind as string;
    const at = (key: string) => `${path}.${key}`;
    if (identityTargetKinds.includes(kind)) {
      yield* fields(item, ["kind", "identity"], path);
      yield* identity(item.identity, at("identity"));
    } else if (nameTargetKinds.includes(kind)) {
      yield* fields(item, ["kind", "name"], path);
      yield* text(item.name, at("name"));
    } else if (kind === "column") {
      yield* fields(item, ["kind", "column", "table"], path);
      yield* text(item.column, at("column"));
      yield* identity(item.table, at("table"));
    } else if (kind === "viewColumn") {
      yield* fields(item, ["kind", "column", "view"], path);
      yield* text(item.column, at("column"));
      yield* identity(item.view, at("view"));
    } else if (kind === "index") {
      yield* fields(item, ["kind", "index", "table"], path);
      yield* text(item.index, at("index"));
      yield* identity(item.table, at("table"));
    } else if (kind === "constraint") {
      yield* fields(item, ["kind", "constraint", "table"], path);
      yield* constraint(item.constraint, at("constraint"));
      yield* identity(item.table, at("table"));
    } else if (kind === "function") {
      yield* fields(item, ["kind", "identity", "signature"], path);
      yield* identity(item.identity, at("identity"));
      yield* array(item.signature, at("signature"), semanticValue);
    } else if (kind === "trigger" || kind === "policy" || kind === "rule") {
      yield* fields(item, ["kind", "name", "target"], path);
      yield* text(item.name, at("name"));
      yield* identity(item.target, at("target"));
    } else if (kind === "transform") {
      yield* fields(item, ["kind", "language", "type"], path);
      yield* text(item.language, at("language"));
      yield* semanticValue(item.type, at("type"));
    } else if (kind === "operator") {
      yield* fields(item, ["kind", "identity", "left", "right"], path);
      yield* identity(item.identity, at("identity"));
      if (Object.hasOwn(item, "left")) {
        yield* semanticValue(item.left, at("left"));
      }
      yield* semanticValue(item.right, at("right"));
    } else if (kind === "cast") {
      yield* fields(item, ["kind", "source", "target"], path);
      yield* semanticValue(item.source, at("source"));
      yield* semanticValue(item.target, at("target"));
    } else if (kind === "operatorFamily" || kind === "operatorClass") {
      yield* fields(item, ["kind", "identity", "method"], path);
      yield* identity(item.identity, at("identity"));
      yield* text(item.method, at("method"));
    } else if (kind === "namespace") {
      yield* fields(item, ["kind", "identity"], path);
      yield* namespaceIdentity(item.identity, at("identity"));
    } else {
      return yield* fail(at("kind"), "a recognized comment target kind");
    }
  });

/** A security label: its text, optional provider and the labelled object. */
const securityLabel = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["label", "provider", "target"], path);
    yield* text(item.label, `${path}.label`);
    if (Object.hasOwn(item, "provider")) {
      yield* text(item.provider, `${path}.provider`);
    }
    yield* commentTarget(item.target, `${path}.target`);
  });

/** The `CommentTarget` kinds that have privileges. */
const privilegeTargetKinds = [
  "table",
  "view",
  "column",
  "viewColumn",
  "sequence",
  "enum",
  "type",
  "domain",
  "function",
  "language",
  "foreignDataWrapper",
  "server",
  "namespace",
];

const privilegeItem = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["grantable", "grantee", "grantor", "privilege"], path);
    if (typeof item.grantable !== "boolean") {
      yield* fail(`${path}.grantable`, "a boolean");
    }
    for (const key of ["grantee", "grantor", "privilege"]) {
      yield* text(item[key], `${path}.${key}`);
    }
  });

/** The access list of one object: its items, possibly none, and its target. */
const privileges = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["items", "target"], path);
    yield* array(item.items, `${path}.items`, privilegeItem);
    yield* commentTarget(item.target, `${path}.target`);
    const { kind } = item.target as { readonly kind: string };
    if (!privilegeTargetKinds.includes(kind)) {
      yield* fail(`${path}.target.kind`, "a kind of object with privileges");
    }
  });

const defaultPrivilegeObjects = [
  "tables",
  "sequences",
  "functions",
  "types",
  "schemas",
  "largeObjects",
];

/** The default privileges of one role, schema (or all) and object kind. */
const defaultPrivileges = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["items", "objects", "role", "schema"], path);
    yield* array(item.items, `${path}.items`, privilegeItem);
    yield* text(item.role, `${path}.role`);
    if (Object.hasOwn(item, "schema")) {
      yield* text(item.schema, `${path}.schema`);
    }
    if (!defaultPrivilegeObjects.includes(item.objects as string)) {
      yield* fail(`${path}.objects`, "a kind of object with default privileges");
    }
  });

const transform = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["language", "type", "definition", "comment"], path);
    yield* comment(item, path);
    yield* text(item.language, `${path}.language`);
    yield* semanticValue(item.type, `${path}.type`);
    yield* properties(item.definition, `${path}.definition`);
  });

const accessMethod = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["name", "kind", "definition", "comment"], path);
    yield* comment(item, path);
    yield* text(item.name, `${path}.name`);
    if (item.kind !== "index" && item.kind !== "table") {
      yield* fail(`${path}.kind`, '"index" or "table"');
    }
    yield* properties(item.definition, `${path}.definition`);
  });

const operator = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "left", "right", "definition", "comment"], path);
    yield* comment(item, path);
    yield* identity(item.identity, `${path}.identity`);
    if (Object.hasOwn(item, "left")) {
      yield* semanticValue(item.left, `${path}.left`);
    }
    yield* semanticValue(item.right, `${path}.right`);
    yield* properties(item.definition, `${path}.definition`);
  });

const operatorClass = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "definition", "comment"], path);
    yield* comment(item, path);
    yield* identity(item.identity, `${path}.identity`);
    yield* properties(item.definition, `${path}.definition`);
  });

const operatorFamily = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "method", "definition", "classes", "comment"], path);
    yield* comment(item, path);
    yield* identity(item.identity, `${path}.identity`);
    yield* text(item.method, `${path}.method`);
    yield* properties(item.definition, `${path}.definition`);
    if (Object.hasOwn(item, "classes")) {
      yield* array(item.classes, `${path}.classes`, operatorClass);
    }
  });

const textSearchObject = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "kind", "definition", "comment"], path);
    yield* comment(item, path);
    yield* identity(item.identity, `${path}.identity`);
    if (
      item.kind !== "configuration" &&
      item.kind !== "dictionary" &&
      item.kind !== "parser" &&
      item.kind !== "template"
    ) {
      yield* fail(`${path}.kind`, '"configuration", "dictionary", "parser" or "template"');
    }
    yield* properties(item.definition, `${path}.definition`);
  });

const cast = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["source", "target", "definition", "comment"], path);
    yield* comment(item, path);
    yield* semanticValue(item.source, `${path}.source`);
    yield* semanticValue(item.target, `${path}.target`);
    yield* properties(item.definition, `${path}.definition`);
  });

const foreignDataOption = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["name", "value"], path);
    yield* text(item.name, `${path}.name`);
    yield* text(item.value, `${path}.value`);
  });

const foreignData = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    if (item.kind === "userMapping") {
      yield* fields(item, ["kind", "role", "server", "definition", "options"], path);
      yield* text(item.role, `${path}.role`);
      yield* text(item.server, `${path}.server`);
    } else {
      if (item.kind !== "foreignDataWrapper" && item.kind !== "server") {
        return yield* fail(`${path}.kind`, '"foreignDataWrapper", "server" or "userMapping"');
      }
      yield* fields(item, ["kind", "name", "definition", "options", "comment"], path);
      yield* comment(item, path);
      yield* text(item.name, `${path}.name`);
    }
    yield* properties(item.definition, `${path}.definition`);
    if (Object.hasOwn(item, "options")) {
      yield* array(item.options, `${path}.options`, foreignDataOption);
    }
  });

const rule = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "name", "target", "definition", "comment"], path);
    yield* comment(item, path);
    yield* identity(item.identity, `${path}.identity`);
    yield* text(item.name, `${path}.name`);
    yield* identity(item.target, `${path}.target`);
    yield* properties(item.definition, `${path}.definition`);
  });

// Policies and statistics have the fields of a rule: owner, name, target, definition and comment.
const policy = rule;

const databaseEnum = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["identity", "name", "values", "options", "comment"], path);
    yield* comment(item, path);
    if (Object.hasOwn(item, "options")) {
      yield* properties(item.options, `${path}.options`);
    }
    yield* identity(item.identity, `${path}.identity`);
    yield* text(item.name, `${path}.name`);
    const labels = new Set<unknown>();
    yield* array(item.values, `${path}.values`, (label, at) =>
      Result.gen(function* () {
        yield* text(label, at);
        if (labels.has(label)) {
          yield* fail(at, "a distinct label");
        }
        labels.add(label);
      }),
    );
  });

/** An empty `definition`: externals carry only a name. */
const emptyDefinition = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const definition = yield* record(value, path);
    if (Reflect.ownKeys(definition).length) {
      yield* fail(path, "an empty object");
    }
  });

const externalName = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["name"], path);
    yield* text(item.name, `${path}.name`);
  });

const environmentObject = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["name", "definition"], path);
    yield* text(item.name, `${path}.name`);
    yield* properties(item.definition, `${path}.definition`);
  });

const environmentChange = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["action", "kind", "name"], path);
    if (item.action !== "alter" && item.action !== "create" && item.action !== "drop") {
      return yield* fail(`${path}.action`, '"alter", "create" or "drop"');
    }
    if (
      item.kind !== "database" &&
      item.kind !== "parameter" &&
      item.kind !== "role" &&
      item.kind !== "tablespace"
    ) {
      return yield* fail(`${path}.kind`, '"database", "parameter", "role" or "tablespace"');
    }
    yield* text(item.name, `${path}.name`);
  });

const environment = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["changes", "databases", "parameters", "roles", "tablespaces"], path);
    if (Object.hasOwn(item, "changes")) {
      yield* array(item.changes, `${path}.changes`, environmentChange);
    }
    for (const key of ["databases", "parameters", "roles", "tablespaces"] as const) {
      if (Object.hasOwn(item, key)) {
        yield* array(item[key], `${path}.${key}`, environmentObject);
      }
    }
  });

const externalPublication = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["name", "definition"], path);
    yield* text(item.name, `${path}.name`);
    yield* emptyDefinition(item.definition, `${path}.definition`);
  });

const externalForeignData = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    if (item.kind !== "foreignDataWrapper" && item.kind !== "server") {
      return yield* fail(`${path}.kind`, '"foreignDataWrapper" or "server"');
    }
    yield* fields(item, ["kind", "name", "definition"], path);
    yield* text(item.name, `${path}.name`);
    yield* emptyDefinition(item.definition, `${path}.definition`);
  });

const publicationMember = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["publication", "table", "definition"], path);
    yield* text(item.publication, `${path}.publication`);
    yield* identity(item.table, `${path}.table`);
    yield* properties(item.definition, `${path}.definition`);
  });

const externals = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(
      item,
      [
        "databases",
        "enums",
        "extensions",
        "foreignData",
        "functions",
        "publications",
        "roles",
        "tables",
        "tablespaces",
      ],
      path,
    );
    for (const key of ["databases", "roles", "tablespaces"] as const) {
      if (Object.hasOwn(item, key)) {
        yield* array(item[key], `${path}.${key}`, externalName);
      }
    }
    if (Object.hasOwn(item, "foreignData")) {
      yield* array(item.foreignData, `${path}.foreignData`, externalForeignData);
    }
    if (Object.hasOwn(item, "publications")) {
      yield* array(item.publications, `${path}.publications`, externalPublication);
    }
    if (Object.hasOwn(item, "enums")) {
      yield* array(item.enums, `${path}.enums`, databaseEnum);
    }
    if (Object.hasOwn(item, "extensions")) {
      yield* array(item.extensions, `${path}.extensions`, extension);
    }
    if (Object.hasOwn(item, "functions")) {
      yield* array(item.functions, `${path}.functions`, databaseFunction);
    }
    if (Object.hasOwn(item, "tables")) {
      yield* array(item.tables, `${path}.tables`, table);
    }
  });

const virtualColumn = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["hidden", "key", "name"], path);
    if (Object.hasOwn(item, "hidden") && item.hidden !== true) {
      yield* fail(`${path}.hidden`, "true");
    }
    yield* text(item.key, `${path}.key`);
    yield* text(item.name, `${path}.name`);
  });

const virtualTable = (value: unknown, path: string): Check =>
  Result.gen(function* () {
    const item = yield* record(value, path);
    yield* fields(item, ["columns", "definition", "identity", "module", "name"], path);
    yield* identity(item.identity, `${path}.identity`);
    yield* text(item.name, `${path}.name`);
    yield* text(item.module, `${path}.module`);
    yield* properties(item.definition, `${path}.definition`);
    if (Object.hasOwn(item, "columns")) {
      yield* array(item.columns, `${path}.columns`, virtualColumn);
    }
  });

const database = (value: unknown): Result.Result<DatabaseSchema, SchemaModelError> =>
  Result.gen(function* () {
    const database = yield* record(value, "$database");
    yield* fields(
      database,
      [
        "namespaces",
        "tables",
        "views",
        "virtualTables",
        "triggers",
        "sequences",
        "functions",
        "environment",
        "externals",
        "extensions",
        "eventTriggers",
        "languages",
        "transforms",
        "accessMethods",
        "conversions",
        "rules",
        "policies",
        "publications",
        "publicationMembers",
        "statistics",
        "subscriptions",
        "securityLabels",
        "privileges",
        "defaultPrivileges",
        "enums",
        "types",
        "domains",
        "collations",
        "casts",
        "operators",
        "operatorFamilies",
        "textSearch",
        "foreignData",
      ],
      "$database",
    );
    if (Object.hasOwn(database, "foreignData")) {
      yield* array(database.foreignData, "$database.foreignData", foreignData);
    }
    if (Object.hasOwn(database, "casts")) {
      yield* array(database.casts, "$database.casts", cast);
    }
    if (Object.hasOwn(database, "textSearch")) {
      yield* array(database.textSearch, "$database.textSearch", textSearchObject);
    }
    if (Object.hasOwn(database, "operators")) {
      yield* array(database.operators, "$database.operators", operator);
    }
    if (Object.hasOwn(database, "operatorFamilies")) {
      yield* array(database.operatorFamilies, "$database.operatorFamilies", operatorFamily);
    }
    if (Object.hasOwn(database, "languages")) {
      yield* array(database.languages, "$database.languages", namedProperties);
    }
    if (Object.hasOwn(database, "transforms")) {
      yield* array(database.transforms, "$database.transforms", transform);
    }
    if (Object.hasOwn(database, "accessMethods")) {
      yield* array(database.accessMethods, "$database.accessMethods", accessMethod);
    }
    if (Object.hasOwn(database, "publications")) {
      yield* array(database.publications, "$database.publications", namedProperties);
    }
    if (Object.hasOwn(database, "publicationMembers")) {
      yield* array(database.publicationMembers, "$database.publicationMembers", publicationMember);
    }
    if (Object.hasOwn(database, "subscriptions")) {
      yield* array(database.subscriptions, "$database.subscriptions", namedProperties);
    }
    if (Object.hasOwn(database, "securityLabels")) {
      yield* array(database.securityLabels, "$database.securityLabels", securityLabel);
    }
    if (Object.hasOwn(database, "privileges")) {
      yield* array(database.privileges, "$database.privileges", privileges);
    }
    if (Object.hasOwn(database, "defaultPrivileges")) {
      yield* array(database.defaultPrivileges, "$database.defaultPrivileges", defaultPrivileges);
    }
    if (Object.hasOwn(database, "conversions")) {
      yield* array(database.conversions, "$database.conversions", databaseConversion);
    }
    if (Object.hasOwn(database, "types")) {
      yield* array(database.types, "$database.types", databaseType);
    }
    if (Object.hasOwn(database, "domains")) {
      yield* array(database.domains, "$database.domains", databaseDomain);
    }
    if (Object.hasOwn(database, "collations")) {
      yield* array(database.collations, "$database.collations", databaseCollation);
    }
    if (Object.hasOwn(database, "enums")) {
      yield* array(database.enums, "$database.enums", databaseEnum);
    }
    if (Object.hasOwn(database, "extensions")) {
      yield* array(database.extensions, "$database.extensions", extension);
    }
    if (Object.hasOwn(database, "eventTriggers")) {
      yield* array(database.eventTriggers, "$database.eventTriggers", eventTrigger);
    }
    if (Object.hasOwn(database, "rules")) {
      yield* array(database.rules, "$database.rules", rule);
    }
    if (Object.hasOwn(database, "policies")) {
      yield* array(database.policies, "$database.policies", policy);
    }
    if (Object.hasOwn(database, "statistics")) {
      yield* array(database.statistics, "$database.statistics", policy);
    }
    if (Object.hasOwn(database, "environment")) {
      yield* environment(database.environment, "$database.environment");
    }
    if (Object.hasOwn(database, "externals")) {
      yield* externals(database.externals, "$database.externals");
    }
    if (Object.hasOwn(database, "functions")) {
      yield* array(database.functions, "$database.functions", databaseFunction);
    }
    if (Object.hasOwn(database, "namespaces")) {
      yield* array(database.namespaces, "$database.namespaces", namespace);
    }
    yield* array(database.tables, "$database.tables", table);
    if (Object.hasOwn(database, "views")) {
      yield* array(database.views, "$database.views", view);
    }
    if (Object.hasOwn(database, "virtualTables")) {
      yield* array(database.virtualTables, "$database.virtualTables", virtualTable);
    }
    if (Object.hasOwn(database, "triggers")) {
      yield* array(database.triggers, "$database.triggers", trigger);
    }
    if (Object.hasOwn(database, "sequences")) {
      yield* array(database.sequences, "$database.sequences", sequence);
    }
    return value as DatabaseSchema;
  });

/** Validate external/JSON-restored models before core or a dialect consumes them. */
export const decodeDatabaseSchema = (
  value: unknown,
): Effect.Effect<DatabaseSchema, SchemaModelError> =>
  Effect.flatMap(
    // Exotic inputs such as proxies can throw from their traps while being inspected.
    Effect.try({
      catch: () => new SchemaModelError({ message: "Invalid database model", path: "$database" }),
      try: () => database(value),
    }),
    Effect.fromResult,
  );
