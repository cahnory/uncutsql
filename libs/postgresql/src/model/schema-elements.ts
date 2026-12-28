import { isOwnerWord } from "../codecs/alter-table.ts";
import type { CreateSchema, SchemaElement } from "../codecs/create-schema.ts";
import type { CreateTable } from "../codecs/create-table/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { serialSpelling } from "../codecs/type-name.ts";
import { identitySequenceName } from "../migration/names.ts";
import { qualifyNames } from "./statement-names.ts";

/*
 * The elements of `CREATE SCHEMA` (ADR 0061 Decision 6.1). PostgreSQL's `CreateSchemaCommand` runs
 * them as statements of the new schema, after it, in the order of their kind and not as written,
 * with the new schema first on `search_path`; the `GRANT`s run last, as written. The plan is those
 * statements: the schema without its elements, then each element with its schema written and the
 * names it takes from the new schema qualified. The new schema holds nothing else, so a name the
 * elements do not create is read from the current `search_path`, as in any statement.
 */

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

/** `element` with its names that the new schema holds, relations and their row types, qualified by it. */
const qualified = (
  element: SchemaElement,
  schema: string,
  local: ReadonlySet<string>,
): Statement => {
  const inSchema = (name: string) => (local.has(name) ? schema : undefined);
  return qualifyNames<Statement>(
    element._tag === "GrantPrivileges" ? element : { ...element, schema },
    {
      created: inSchema,
      named: (kind, name) => (kind === "relation" || kind === "type" ? inSchema(name) : undefined),
    },
  );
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
      element._tag === "GrantPrivileges" ? [qualified(element, schema, local)] : [],
    ),
  ];
  const { elements: _elements, ...head } = statement;
  return { kind: "expand", statements: [{ ...head, name: schema } as Statement, ...ordered] };
};
