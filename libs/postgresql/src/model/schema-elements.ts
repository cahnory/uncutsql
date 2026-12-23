import { isRecord } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type { CreateSchema, SchemaElement } from "../codecs/create-schema.ts";
import type { CreateTable } from "../codecs/create-table/types.ts";
import type { GrantPrivileges } from "../codecs/grant.ts";
import type { Statement } from "../codecs/schema.ts";
import { serialSpelling } from "../codecs/type-name.ts";
import { identitySequenceName } from "../migration/names.ts";
import { parseRegclass, regclassLiteral } from "./sequences.ts";

/*
 * The elements of `CREATE SCHEMA` (ADR 0061 Decision 6.1). PostgreSQL's `CreateSchemaCommand` runs
 * them as statements of the new schema, after it, in the order of their kind and not as written,
 * with the new schema first on `search_path`; the `GRANT`s run last, as written. The plan is those
 * statements: the schema without its elements, then each element with its schema written and the
 * names it takes from the new schema qualified. A name the elements do not create is read from
 * `public`, which follows the new schema on `search_path`.
 */

type Json = Readonly<Record<string, unknown>>;

/** The statements that replace a `CREATE SCHEMA`, or why it replays as a single statement. */
export type SchemaPlan =
  /** `statements` start with the `CREATE SCHEMA` without its elements. */
  | { readonly kind: "expand"; readonly statements: readonly Statement[] }
  /** PostgreSQL refuses the statement: an element names another schema. */
  | { readonly element: SchemaElement; readonly kind: "refused"; readonly message: string }
  /** A form whose effect depends on what only the server knows: refused by design (ADR 0053). */
  | { readonly kind: "opaque"; readonly message: string };

/** The role named `AUTHORIZATION`, unless it is a role word, which the model leaves out. */
export const schemaOwner = (statement: CreateSchema): string | undefined =>
  statement.authorization === undefined || isOwnerWord(statement.authorization)
    ? undefined
    : statement.authorization;

/** The name of the schema: the written one, or the role's, unless a role word hides it. */
export const schemaName = (statement: CreateSchema): string | undefined =>
  statement.name ?? schemaOwner(statement);

/** The order PostgreSQL runs the elements in: sequences, tables, views, indexes, triggers. */
const kindOrder = ["CreateSequence", "CreateTable", "CreateView", "CreateIndex", "CreateTrigger"];

const sequenceFunctions = ["currval", "nextval", "setval"];

const qualifyName = (value: Json, schema: string, local: ReadonlySet<string>, key = "table") =>
  value["schema"] === undefined && typeof value[key] === "string" && local.has(value[key])
    ? { ...value, schema }
    : value;

/** `regclass` text of a sequence function's first argument, qualified when it names a local one. */
const qualifyRegclass = (
  argument: unknown,
  schema: string,
  local: ReadonlySet<string>,
): unknown => {
  if (!isRecord(argument)) {
    return argument;
  }
  if (argument["_tag"] === "CastExpression") {
    return { ...argument, expression: qualifyRegclass(argument["expression"], schema, local) };
  }
  if (argument["_tag"] !== "StringLiteral") {
    return argument;
  }
  const name = parseRegclass(String(argument["value"]));
  return name !== undefined && name.schema === undefined && local.has(name.name)
    ? { ...argument, value: regclassLiteral({ name: name.name, schema }) }
    : argument;
};

/** `node` with the names that the new schema holds, written without schema, qualified by it. */
const qualifyNames = (
  node: unknown,
  schema: string,
  local: ReadonlySet<string>,
  ctes: ReadonlySet<string>,
): unknown => {
  if (Array.isArray(node)) {
    return node.map((item) => qualifyNames(item, schema, local, ctes));
  }
  if (!isRecord(node)) {
    return node;
  }
  let inner = ctes;
  let value: Json = node;
  switch (node["_tag"]) {
    case "Query":
      inner = new Set([
        ...ctes,
        ...((node["with"] ?? []) as readonly Json[]).map((cte) => cte["name"] as string),
      ]);
      break;
    case "TableReference":
      value = ctes.has(node["table"] as string) ? node : qualifyName(node, schema, local);
      break;
    case "References":
    case "ForeignKey":
      value = qualifyName(node, schema, local);
      break;
    case "Like":
      value = { ...node, source: qualifyName(node["source"] as Json, schema, local, "name") };
      break;
    case "OwnedBy":
      value = isRecord(node["owner"])
        ? { ...node, owner: qualifyName(node["owner"], schema, local) }
        : node;
      break;
    case "FunctionCall":
      if (
        sequenceFunctions.includes(node["name"] as string) &&
        (node["schema"] === undefined || node["schema"] === "pg_catalog") &&
        Array.isArray(node["arguments"]) &&
        node["arguments"].length > 0
      ) {
        const [first, ...rest] = node["arguments"] as readonly unknown[];
        value = { ...node, arguments: [qualifyRegclass(first, schema, local), ...rest] };
      }
      break;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, qualifyNames(item, schema, local, inner)]),
  );
};

/** The sequences the serial and identity columns of a table element create. */
const columnSequences = (table: CreateTable): readonly string[] =>
  table.elements.flatMap((item) => {
    if (item._tag !== "ColumnDefinition") {
      return [];
    }
    const identity = item.constraints.find((constraint) => constraint._tag === "Identity");
    const written = identity?.options?.find((option) => option._tag === "SequenceName");
    return identity !== undefined || serialSpelling(item.type) !== undefined
      ? [written?.name ?? identitySequenceName(table.name, item.name)]
      : [];
  });

/** The names, written without schema, of the relations the elements create. */
const createdNames = (elements: readonly SchemaElement[]): ReadonlySet<string> =>
  new Set(
    elements.flatMap((element) => {
      switch (element._tag) {
        case "CreateTable":
          return [element.name, ...columnSequences(element)];
        case "CreateSequence":
        case "CreateView":
          return [element.name];
        default:
          return [];
      }
    }),
  );

/** A `GRANT` element, its relations and row types of the new schema qualified by it. */
const qualifiedGrant = (
  grant: GrantPrivileges,
  schema: string,
  local: ReadonlySet<string>,
): Statement => {
  const { target } = grant;
  return "objects" in target
    ? {
        ...grant,
        target: {
          ...target,
          objects: target.objects.map((item) =>
            item.schema === undefined && local.has(item.name) ? { ...item, schema } : item,
          ),
        },
      }
    : grant;
};

const qualified = (element: SchemaElement, schema: string, local: ReadonlySet<string>) => {
  const walked = qualifyNames({ ...element, schema }, schema, local, new Set()) as Json;
  if (element._tag !== "CreateTable") {
    return walked as unknown as Statement;
  }
  const parent = (item: unknown) => qualifyName(item as Json, schema, local, "name");
  return {
    ...walked,
    ...(element.inherits === undefined
      ? {}
      : { inherits: element.inherits.map((item) => parent(item)) }),
    ...(element.partitionOf === undefined
      ? {}
      : {
          partitionOf: {
            ...(walked["partitionOf"] as Json),
            parent: parent(element.partitionOf.parent),
          },
        }),
    ...(element.ofType === undefined ? {} : { ofType: parent(element.ofType) }),
  } as unknown as Statement;
};

/**
 * How `statement` replays. Without elements, or without a name and with a role word, the plan is
 * the statement itself and `undefined`.
 */
export const schemaPlan = (statement: CreateSchema): SchemaPlan | undefined => {
  const elements = statement.elements ?? [];
  if (statement.name === undefined && statement.authorization !== undefined) {
    if (isOwnerWord(statement.authorization)) {
      return {
        kind: "opaque",
        message: `CREATE SCHEMA AUTHORIZATION ${statement.authorization}: write the schema's name: CREATE SCHEMA name AUTHORIZATION CURRENT_USER`,
      };
    }
  }
  if (elements.length === 0) {
    return undefined;
  }
  const schema = schemaName(statement)!;
  for (const element of elements) {
    if (element._tag !== "GrantPrivileges") {
      // The schema it is written in (an index and a trigger take their table's).
      const written = element.schema;
      if (written !== undefined && written !== schema) {
        return {
          element,
          kind: "refused",
          message: `CREATE specifies a schema (${written}) different from the one being created (${schema})`,
        };
      }
    }
  }
  const local = createdNames(elements);
  const ordered = [
    ...kindOrder.flatMap((tag) =>
      elements
        .filter((element) => element._tag === tag)
        .map((item) => qualified(item, schema, local)),
    ),
    ...elements.flatMap((element) =>
      element._tag === "GrantPrivileges" ? [qualifiedGrant(element, schema, local)] : [],
    ),
  ];
  const { elements: _elements, ...head } = statement;
  return { kind: "expand", statements: [{ ...head, name: schema } as Statement, ...ordered] };
};
