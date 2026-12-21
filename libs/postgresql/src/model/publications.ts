import { tableKey } from "@uncutsql/core";
import type {
  DatabasePublication,
  DatabasePublicationMember,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord, taggedNodes } from "@uncutsql/core/utils";

import type { Expression } from "../codecs/expression/types.ts";
import { subqueryTags } from "../codecs/expression/types.ts";
import type {
  PublicationObject,
  PublicationParameters,
  PublishAction,
} from "../codecs/publication.ts";
import type { Statement } from "../codecs/schema.ts";
import { isBuiltinTypeName } from "../codecs/type-name.ts";
import type { Structure } from "./alterations.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import { rewriteRelation } from "./column-uses.ts";
import type { RelationChange } from "./column-uses.ts";
import { ownerOption } from "./identity.ts";
import { replicaIdentityColumns } from "./index-properties.ts";
import { partitionLinkOf } from "./partitions.ts";
import type { ColumnsOf, Entry } from "./scopes.ts";
import { unloggedOption } from "./table-options.ts";

/*
 * Publications (ADR 0073 Decision 11). `definition` keys, defaults absent (Decision 2.2):
 * `postgresql:allTables` (`true`), `postgresql:tables` (the members PostgreSQL records in
 * `pg_publication_rel`, by schema and name, each `{ schema, name, columns?, where? }` with `where` the
 * resolved row filter), `postgresql:schemas` (sorted), `postgresql:publish` (the actions, in
 * PostgreSQL's order, when not all four), `postgresql:viaRoot` (`true`), `postgresql:generatedColumns`
 * (`stored`) and `postgresql:owner`. Publications fire nothing in replay and have no data-flow effect
 * but the refusals of Decision 11.4.
 */

const allTablesOption = "postgresql:allTables";
const tablesOption = "postgresql:tables";
const schemasOption = "postgresql:schemas";
const publishOption = "postgresql:publish";
const viaRootOption = "postgresql:viaRoot";
const generatedColumnsOption = "postgresql:generatedColumns";

/** Why PostgreSQL refuses a statement, as the replay reports it. */
export interface PublicationRefusal {
  readonly code: string;
  readonly message: string;
}

/** One member of `pg_publication_rel`. */
export interface PublicationMember {
  readonly columns?: readonly string[];
  readonly identity: TableIdentity;
  /** The row filter as the replay resolved it. */
  readonly where?: SchemaValue;
}

/** A publication as the replay holds it. */
export interface PublicationState {
  readonly allTables: boolean;
  readonly generatedColumns: "none" | "stored";
  readonly members: readonly PublicationMember[];
  readonly owner?: string;
  readonly publish: readonly PublishAction[];
  readonly schemas: readonly string[];
  readonly viaRoot: boolean;
}

const allActions: readonly PublishAction[] = ["insert", "update", "delete", "truncate"];

const emptyState: PublicationState = {
  allTables: false,
  generatedColumns: "none",
  members: [],
  publish: allActions,
  schemas: [],
  viaRoot: false,
};

const refuse = (message: string, detail?: string): { readonly refusal: PublicationRefusal } => ({
  refusal: {
    code: "IncompatibleChange",
    message: detail === undefined ? message : `${message}. ${detail}`,
  },
});

/** Publications by name. */
export const byPublication = (left: DatabasePublication, right: DatabasePublication): number =>
  compareCodePoints(left.name, right.name);

const memberOrder = (left: PublicationMember, right: PublicationMember): number =>
  compareCodePoints(tableKey(left.identity), tableKey(right.identity));

/** The state a definition holds, or `undefined` for one this dialect does not write. */
export const publicationState = (definition: unknown): PublicationState | undefined => {
  if (!isRecord(definition)) {
    return undefined;
  }
  const tables = definition[tablesOption];
  const schemas = definition[schemasOption];
  const publish = definition[publishOption];
  const owner = definition[ownerOption];
  const members: PublicationMember[] = [];
  for (const item of Array.isArray(tables) ? tables : tables === undefined ? [] : [undefined]) {
    if (
      !isRecord(item) ||
      typeof item["schema"] !== "string" ||
      typeof item["name"] !== "string" ||
      (item["columns"] !== undefined &&
        !(
          Array.isArray(item["columns"]) &&
          item["columns"].length > 0 &&
          item["columns"].every((column) => typeof column === "string")
        ))
    ) {
      return undefined;
    }
    members.push({
      ...(item["columns"] === undefined ? {} : { columns: item["columns"] as readonly string[] }),
      identity: { name: item["name"], schema: item["schema"] },
      ...(item["where"] === undefined ? {} : { where: item["where"] as SchemaValue }),
    });
  }
  if (
    (schemas !== undefined &&
      !(Array.isArray(schemas) && schemas.every((item) => typeof item === "string"))) ||
    (publish !== undefined &&
      !(
        Array.isArray(publish) &&
        publish.every((item) => allActions.includes(item as PublishAction))
      )) ||
    (definition[allTablesOption] !== undefined && definition[allTablesOption] !== true) ||
    (definition[viaRootOption] !== undefined && definition[viaRootOption] !== true) ||
    (definition[generatedColumnsOption] !== undefined &&
      definition[generatedColumnsOption] !== "stored") ||
    (owner !== undefined && typeof owner !== "string") ||
    (definition[allTablesOption] === true && (members.length > 0 || schemas !== undefined))
  ) {
    return undefined;
  }
  return {
    allTables: definition[allTablesOption] === true,
    generatedColumns: definition[generatedColumnsOption] === "stored" ? "stored" : "none",
    members,
    ...(owner === undefined ? {} : { owner: owner as string }),
    publish: (publish as readonly PublishAction[] | undefined) ?? allActions,
    schemas: (schemas as readonly string[] | undefined) ?? [],
    viaRoot: definition[viaRootOption] === true,
  };
};

/** The definition of `state`: defaults absent, members and schemas sorted. */
export const publicationDefinition = (
  state: PublicationState,
): { readonly [key: string]: SchemaValue } => ({
  ...(state.allTables ? { [allTablesOption]: true } : {}),
  ...(state.generatedColumns === "stored" ? { [generatedColumnsOption]: "stored" } : {}),
  ...(state.publish.length === allActions.length ? {} : { [publishOption]: [...state.publish] }),
  ...(state.schemas.length === 0
    ? {}
    : { [schemasOption]: state.schemas.toSorted(compareCodePoints) }),
  ...(state.members.length === 0
    ? {}
    : {
        [tablesOption]: state.members.toSorted(memberOrder).map((member) => ({
          ...(member.columns === undefined ? {} : { columns: [...member.columns] }),
          name: member.identity.name,
          schema: member.identity.schema!,
          ...(member.where === undefined ? {} : { where: member.where }),
        })),
      }),
  ...(state.viaRoot ? { [viaRootOption]: true } : {}),
  ...(state.owner === undefined ? {} : { [ownerOption]: state.owner }),
});

/** A new publication: the parameters written over the defaults. */
export const initialPublication = (
  parameters: PublicationParameters | undefined,
  allTables: boolean,
): PublicationState => withParameters({ ...emptyState, allTables }, parameters);

/** `state` with the parameters written applied. */
export const withParameters = (
  state: PublicationState,
  parameters: PublicationParameters | undefined,
): PublicationState => ({
  ...state,
  ...(parameters?.generatedColumns === undefined
    ? {}
    : { generatedColumns: parameters.generatedColumns }),
  ...(parameters?.publish === undefined ? {} : { publish: parameters.publish }),
  ...(parameters?.viaRoot === undefined ? {} : { viaRoot: parameters.viaRoot }),
});

/** `state` owned by `role`; the words that denote the running role clear it. */
export const withPublicationOwner = (
  state: PublicationState,
  role: string | undefined,
): PublicationState => {
  const { owner: _owner, ...rest } = state;
  return role === undefined ? rest : { ...rest, owner: role };
};

/** The refusal of `ALTER PUBLICATION … SET (publish_via_partition_root = false)`, as PostgreSQL words it. */
export const viaRootRefusal = (
  name: string,
  state: PublicationState,
  partitioned: (identity: TableIdentity) => boolean,
): { readonly refusal: PublicationRefusal } | undefined => {
  for (const member of state.members) {
    if (!partitioned(member.identity)) {
      continue;
    }
    const what =
      member.columns !== undefined
        ? "a column list"
        : member.where !== undefined
          ? "a WHERE clause"
          : undefined;
    if (what !== undefined) {
      return refuse(
        `cannot set parameter "publish_via_partition_root" to false for publication ${JSON.stringify(name)}`,
        `The publication contains ${what} for partitioned table ${JSON.stringify(member.identity.name)}, which is not allowed when "publish_via_partition_root" is false.`,
      );
    }
  }
  return undefined;
};

/** What a statement names, resolved by the replay: the members it adds or drops and the schemas. */
export interface ResolvedObjects {
  readonly schemas: readonly string[];
  readonly tables: readonly PublicationMember[];
}

/**
 * `state` after `action` of `objects` (`ALTER PUBLICATION name ADD | SET | DROP`, or the objects of
 * `CREATE PUBLICATION`, which is an `ADD`), or PostgreSQL's refusal, in the order of
 * `AlterPublicationTables` and `CreatePublication` (publicationcmds.c).
 */
export const changeObjects = (
  name: string,
  state: PublicationState,
  action: "ADD" | "DROP" | "SET",
  objects: ResolvedObjects,
  partitioned: (identity: TableIdentity) => boolean,
): { readonly refusal: PublicationRefusal } | { readonly state: PublicationState } => {
  const quoted = JSON.stringify(name);
  if (state.allTables && (objects.tables.length > 0 || objects.schemas.length > 0)) {
    return {
      refusal: {
        code: "IncompatibleChange",
        message: `publication ${quoted} is defined as FOR ALL TABLES. ${
          objects.tables.length > 0 ? "Tables" : "Schemas"
        } cannot be added to or dropped from FOR ALL TABLES publications.`,
      },
    };
  }
  const has = (identity: TableIdentity) =>
    state.members.some((member) => tableKey(member.identity) === tableKey(identity));
  if (action === "DROP") {
    for (const table of objects.tables) {
      if (!has(table.identity)) {
        return refuse(
          `relation ${JSON.stringify(table.identity.name)} is not part of the publication`,
        );
      }
    }
    for (const schema of objects.schemas) {
      if (!state.schemas.includes(schema)) {
        return refuse(
          `tables from schema ${JSON.stringify(schema)} are not part of the publication`,
        );
      }
    }
    const gone = new Set(objects.tables.map((table) => tableKey(table.identity)));
    return {
      state: {
        ...state,
        members: state.members.filter((member) => !gone.has(tableKey(member.identity))),
        schemas: state.schemas.filter((schema) => !objects.schemas.includes(schema)),
      },
    };
  }
  if (action === "ADD") {
    for (const table of objects.tables) {
      if (has(table.identity)) {
        return refuse(
          `relation ${JSON.stringify(table.identity.name)} is already member of publication ${quoted}`,
        );
      }
    }
    for (const schema of objects.schemas) {
      if (state.schemas.includes(schema)) {
        return refuse(
          `schema ${JSON.stringify(schema)} is already member of publication ${quoted}`,
        );
      }
    }
  }
  const members = action === "SET" ? [...objects.tables] : [...state.members, ...objects.tables];
  const schemas = action === "SET" ? [...objects.schemas] : [...state.schemas, ...objects.schemas];
  for (const table of objects.tables) {
    const label = `${table.identity.schema}.${table.identity.name}`;
    if (table.columns !== undefined && schemas.length > 0) {
      return refuse(
        `cannot use column list for relation ${JSON.stringify(label)} in publication ${quoted}`,
        "Column lists cannot be specified in publications containing FOR TABLES IN SCHEMA elements.",
      );
    }
    if (partitioned(table.identity) && !state.viaRoot) {
      if (table.columns !== undefined) {
        return refuse(
          `cannot use column list for relation ${JSON.stringify(label)} in publication ${quoted}`,
          "Column lists cannot be specified for partitioned tables when publish_via_partition_root is false.",
        );
      }
      if (table.where !== undefined) {
        return refuse(
          `cannot use publication WHERE clause for relation ${JSON.stringify(table.identity.name)}`,
          "WHERE clause cannot be used for a partitioned table when publish_via_partition_root is false.",
        );
      }
    }
  }
  if (objects.schemas.length > 0 && members.some((member) => member.columns !== undefined)) {
    return refuse(
      `cannot add schema to publication ${quoted}`,
      "Schemas cannot be added if any tables that specify a column list are already part of the publication.",
    );
  }
  return {
    state: { ...state, members, schemas: [...new Set(schemas)] },
  };
};

/** The members `keys` and the schemas of `gone` taken out of every publication. */
export const dropPublicationMembers = (
  publications: Map<string, DatabasePublication> | undefined,
  gone: (identity: TableIdentity) => boolean,
  goneSchema: (schema: string) => boolean = () => false,
): void => {
  for (const [name, item] of publications ?? []) {
    const state = publicationState(item.definition);
    if (state === undefined) {
      continue;
    }
    const members = state.members.filter((member) => !gone(member.identity));
    const schemas = state.schemas.filter((schema) => !goneSchema(schema));
    if (members.length !== state.members.length || schemas.length !== state.schemas.length) {
      publications!.set(name, {
        ...item,
        definition: publicationDefinition({ ...state, members, schemas }),
      });
    }
  }
};

/** The publications whose members use the column `column` of the table `key`, with the member. */
export const publicationsUsingColumn = (
  publications: ReadonlyMap<string, DatabasePublication> | undefined,
  key: string,
  usesWhere: (where: SchemaValue) => boolean,
  column: string,
): readonly { readonly name: string; readonly state: PublicationState }[] =>
  [...(publications?.values() ?? [])].flatMap((item) => {
    const state = publicationState(item.definition);
    return state !== undefined &&
      state.members.some(
        (member) =>
          tableKey(member.identity) === key &&
          (member.columns?.includes(column) === true ||
            (member.where !== undefined && usesWhere(member.where))),
      )
      ? [{ name: item.name, state }]
      : [];
  });

/** The columns PostgreSQL has on every table and refuses in a row filter. */
export const systemColumnNames: ReadonlySet<string> = new Set([
  "cmax",
  "cmin",
  "ctid",
  "tableoid",
  "xmax",
  "xmin",
]);

const notAllowed =
  "Only columns, constants, built-in operators, built-in data types, built-in collations, and immutable built-in functions are allowed.";

/**
 * Why a row filter is refused (`check_simple_rowfilter_expr`, publicationcmds.c): a subquery, a
 * system column, a user-defined type, function or operator, or a function that is not immutable.
 * `table` gives the types of the columns.
 */
export const filterProblem = (
  where: Expression,
  table: DatabaseTable,
): PublicationRefusal | undefined => {
  const invalid = (detail: string): PublicationRefusal => ({
    code: "IncompatibleChange",
    message: `invalid publication WHERE expression. ${detail}`,
  });
  for (const tag of subqueryTags) {
    if (taggedNodes(where, tag).length > 0) {
      return invalid(notAllowed);
    }
  }
  const columns = new Map(table.columns.map((column) => [column.name, column]));
  for (const reference of taggedNodes(where, "ColumnReference") as readonly {
    readonly column: string;
  }[]) {
    const column = columns.get(reference.column);
    if (column === undefined) {
      return invalid(
        systemColumnNames.has(reference.column) ? "System columns are not allowed." : notAllowed,
      );
    }
    if (!isBuiltinTypeName(column.dataType as { readonly name: string })) {
      return invalid("User-defined types are not allowed.");
    }
  }
  for (const call of taggedNodes(where, "FunctionCall") as readonly {
    readonly arguments: readonly unknown[] | "*";
    readonly name: string;
    readonly schema?: string;
  }[]) {
    const count = call.arguments === "*" ? 0 : call.arguments.length;
    if (
      call.schema !== undefined ||
      !builtinFunctions().some(
        (candidate) =>
          candidate.name === call.name &&
          candidate.volatility === "immutable" &&
          candidate.argumentTypes.length >= count &&
          candidate.argumentTypes.length - candidate.defaults <= count,
      )
    ) {
      return invalid("User-defined or built-in mutable functions are not allowed.");
    }
  }
  return undefined;
};

/**
 * Why PostgreSQL refuses an `UPDATE` or a `DELETE` of `identity` (`CheckCmdReplicaIdentity`,
 * execReplication.c; ADR 0073 Decision 11.4), at the start of the statement: a row filter or a
 * column list that does not fit the replica identity (42P10), or no replica identity at all
 * (55000). A table is covered by the publications that name it, its schema, `FOR ALL TABLES` and
 * the same for its partition ancestors; the filter and the column list are those of the table, or of
 * the topmost published ancestor when the publication publishes via the partition root. The
 * actions, the row filters and the column lists are combined as `RelationBuildPublicationDesc`
 * does. A publication of a generated column in the identity (`publish_generated_columns`) is not
 * checked.
 */
export const replicaWriteRefusal = (
  state: Structure,
  identity: TableIdentity,
  action: "delete" | "update",
): PublicationRefusal | undefined => {
  const key = tableKey(identity);
  const table = state.relations.get(key);
  const read = (item: DatabasePublication) => publicationState(item.definition);
  const managed = [...(state.publications?.values() ?? [])].flatMap((item) => {
    const held = read(item);
    return held === undefined ? [] : [held];
  });
  // The members of an external publication: it publishes every action, and nothing says whether it
  // publishes via the partition root, so both values are checked (ADR 0073 Decision 17.3).
  const external = [...(state.externalPublicationMembers?.values() ?? [])].flatMap((item) => {
    const held = read(item);
    return held === undefined || held.members.length === 0
      ? []
      : [{ ...held, publish: allActions }];
  });
  if (table === undefined || managed.length + external.length === 0) {
    return undefined;
  }
  const variants =
    external.length === 0
      ? [managed]
      : [false, true].map((viaRoot) => [
          ...managed,
          ...external.map((held) => ({ ...held, viaRoot })),
        ]);
  for (const held of variants) {
    const refusal = replicaRefusal(state, identity, table, key, action, held);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  return undefined;
};

const replicaRefusal = (
  state: Structure,
  identity: TableIdentity,
  table: DatabaseTable,
  key: string,
  action: "delete" | "update",
  states: readonly PublicationState[],
): PublicationRefusal | undefined => {
  const ancestors: string[] = [];
  for (
    let link = partitionLinkOf(table);
    link !== undefined && !ancestors.includes(tableKey(link.parent));
    link = partitionLinkOf(state.relations.get(tableKey(link.parent)))
  ) {
    ancestors.push(tableKey(link.parent));
  }
  const logged = (item: DatabaseTable) => item.options?.[unloggedOption] !== true;
  const covering: {
    readonly entry: PublicationMember | undefined;
    readonly state: PublicationState;
  }[] = [];
  for (const held of states) {
    const named = (at: string) => held.members.find((member) => tableKey(member.identity) === at);
    const covers = (at: string) => {
      const found = state.relations.get(at);
      return (
        named(at) !== undefined ||
        (found !== undefined && held.schemas.includes(found.identity.schema!))
      );
    };
    const own =
      (held.allTables || held.schemas.includes(identity.schema!)) && logged(table)
        ? true
        : covers(key) || ancestors.some(covers);
    if (!own) {
      continue;
    }
    const top = held.viaRoot ? ancestors.filter(covers).at(-1) : undefined;
    covering.push({ entry: named(top ?? key), state: held });
  }
  const publishes = (found: PublicationState, what: PublishAction) => found.publish.includes(what);
  if (!covering.some((item) => publishes(item.state, action))) {
    return undefined;
  }
  const columns = replicaIdentityColumns(state, table);
  const words =
    action === "update"
      ? { message: `cannot update table ${JSON.stringify(identity.name)}`, plural: "updates" }
      : { message: `cannot delete from table ${JSON.stringify(identity.name)}`, plural: "deletes" };
  const invalid = (detail: string): PublicationRefusal => ({
    code: "IncompatibleChange",
    message: `${words.message}. ${detail}`,
  });
  const used = (where: SchemaValue) =>
    (taggedNodes(where, "ColumnReference") as readonly { readonly column: string }[]).some(
      (reference) => columns !== "full" && !(columns ?? []).includes(reference.column),
    );
  if (
    covering.some(
      ({ entry, state: held }) =>
        publishes(held, action) && entry?.where !== undefined && used(entry.where),
    )
  ) {
    return invalid(
      "Column used in the publication WHERE expression is not part of the replica identity.",
    );
  }
  if (
    covering.some(
      ({ entry, state: held }) =>
        publishes(held, action) &&
        entry?.columns !== undefined &&
        // With `REPLICA IDENTITY FULL` any column list is refused: the old row is not in it.
        (columns === "full" || (columns ?? []).some((column) => !entry.columns!.includes(column))),
    )
  ) {
    return invalid("Column list used by the publication does not cover the replica identity.");
  }
  if (columns !== undefined) {
    return undefined;
  }
  return {
    code: "IncompatibleChange",
    message:
      action === "update"
        ? `cannot update table ${JSON.stringify(identity.name)} because it does not have a replica identity and publishes updates. To enable updating the table, set REPLICA IDENTITY using ALTER TABLE.`
        : `cannot delete from table ${JSON.stringify(identity.name)} because it does not have a replica identity and publishes deletes. To enable deleting from the table, set REPLICA IDENTITY using ALTER TABLE.`,
  };
};

/**
 * `member` as a statement object. With `only`, descendants are members of their own: the written
 * table stands for itself.
 */
export const memberObject = (member: PublicationMember, only: boolean): PublicationObject => ({
  _tag: "PublicationTable",
  ...(member.columns === undefined ? {} : { columns: member.columns }),
  schema: member.identity.schema!,
  table: member.identity.name,
  ...(only ? { only: true as const } : {}),
  ...(member.where === undefined ? {} : { where: member.where as unknown as Expression }),
});

/** `TABLES IN SCHEMA schema` as a statement object. */
export const schemaObject = (schema: string): PublicationObject => ({
  _tag: "PublicationSchema",
  schema,
});

/** The parameters of `state` that are not PostgreSQL's defaults, all of them when `all`. */
export const publicationParameters = (
  state: PublicationState,
  all: boolean,
): PublicationParameters => ({
  ...(all || state.generatedColumns === "stored"
    ? { generatedColumns: state.generatedColumns }
    : {}),
  ...(all || state.publish.length !== allActions.length ? { publish: state.publish } : {}),
  ...(all || state.viaRoot ? { viaRoot: state.viaRoot } : {}),
});

/** The model, or an error text, of the publications `items` as statements, in name order. */
export const publicationStatements = (
  items: readonly DatabasePublication[],
  hasDescendants: (identity: TableIdentity) => boolean = () => false,
): { readonly error: string } | { readonly statements: readonly Statement[] } => {
  const statements: Statement[] = [];
  for (const item of items.toSorted(byPublication)) {
    const state = publicationState(item.definition);
    if (state === undefined) {
      return { error: `Publication ${item.name} has a definition PostgreSQL does not represent` };
    }
    const objects: PublicationObject[] = [
      ...state.members
        .toSorted(memberOrder)
        .map((member) => memberObject(member, hasDescendants(member.identity))),
      ...state.schemas.toSorted(compareCodePoints).map(schemaObject),
    ];
    const parameters = publicationParameters(state, false);
    statements.push({
      _tag: "CreatePublication",
      ...(state.allTables ? { allTables: true as const } : {}),
      name: item.name,
      ...(objects.length === 0 ? {} : { objects }),
      ...(Object.keys(parameters).length === 0 ? {} : { parameters }),
    });
    if (state.owner !== undefined) {
      statements.push({ _tag: "AlterPublicationOwner", name: item.name, role: state.owner });
    }
  }
  return { statements };
};

/**
 * A rename of a table or of one of its columns, applied to every publication: the member moves to
 * its new identity, a column list and a row filter follow a renamed column. `commit` stores the
 * result after the table has moved, as the rules do; `unsupported` says why a filter cannot be rewritten.
 */
export const carryPublications = (
  publications: Map<string, DatabasePublication> | undefined,
  change: RelationChange,
  read: ColumnsOf,
  next: TableIdentity,
): { readonly commit: () => void; readonly unsupported?: string } => {
  const changes: [string, DatabasePublication][] = [];
  let unsupported: string | undefined;
  for (const [id, item] of publications ?? []) {
    const state = publicationState(item.definition);
    if (state === undefined) {
      continue;
    }
    let touched = false;
    const members = state.members.map((member) => {
      if (tableKey(member.identity) !== change.relation) {
        return member;
      }
      touched = true;
      const own: Entry = {
        columns: read(member.identity.schema!, member.identity.name),
        name: member.identity.name,
        relation: change.relation,
        schema: member.identity.schema!,
      };
      const where =
        member.where === undefined ? undefined : rewriteRelation(member.where, change, read, [own]);
      unsupported ??= where?.unsupported;
      const rename = (column: string) =>
        change.column !== undefined && column === change.column.from ? change.column.to : column;
      return {
        ...member,
        ...(member.columns === undefined ? {} : { columns: member.columns.map(rename) }),
        identity: next,
        ...(where === undefined ? {} : { where: where.node as SchemaValue }),
      };
    });
    if (touched) {
      changes.push([id, { ...item, definition: publicationDefinition({ ...state, members }) }]);
    }
  }
  return {
    commit: () => changes.forEach(([id, item]) => publications!.set(id, item)),
    ...(unsupported === undefined ? {} : { unsupported }),
  };
};

/** `ALTER SCHEMA from RENAME TO to`: the schemas that publications hold. */
export const renamePublicationSchema = (
  publications: Map<string, DatabasePublication> | undefined,
  from: string,
  to: string,
): void => {
  for (const [id, item] of publications ?? []) {
    const state = publicationState(item.definition);
    if (state?.schemas.includes(from) === true) {
      publications!.set(id, {
        ...item,
        definition: publicationDefinition({
          ...state,
          schemas: state.schemas.map((schema) => (schema === from ? to : schema)),
        }),
      });
    }
  }
};

/** `key` taken out of the publications `names`: what `CASCADE` does for a column they use. */
export const dropMemberFrom = (
  publications: Map<string, DatabasePublication> | undefined,
  names: ReadonlySet<string>,
  key: string,
): void => {
  for (const name of names) {
    const item = publications?.get(name);
    const state = item === undefined ? undefined : publicationState(item.definition);
    if (item !== undefined && state !== undefined) {
      publications!.set(name, {
        ...item,
        definition: publicationDefinition({
          ...state,
          members: state.members.filter((member) => tableKey(member.identity) !== key),
        }),
      });
    }
  }
};

/** A member of an external publication, as the model's `publicationMembers` holds it. */
const externalMemberDefinition = (
  member: PublicationMember,
): { readonly [key: string]: SchemaValue } => ({
  ...(member.columns === undefined ? {} : { "postgresql:columns": [...member.columns] }),
  ...(member.where === undefined ? {} : { "postgresql:where": member.where }),
});

/** The members of the external publications `held`, by publication then table. */
export const externalMembersOf = (
  held: ReadonlyMap<string, DatabasePublication>,
): readonly DatabasePublicationMember[] =>
  [...held.values()].toSorted(byPublication).flatMap((item) =>
    (publicationState(item.definition)?.members ?? []).toSorted(memberOrder).map((member) => ({
      definition: externalMemberDefinition(member),
      publication: item.name,
      table: member.identity,
    })),
  );

/** One `ALTER PUBLICATION p ADD TABLE …` per member of an external publication, in model order. */
export const publicationMemberStatements = (
  members: readonly DatabasePublicationMember[],
  hasDescendants: (identity: TableIdentity) => boolean = () => false,
): readonly Statement[] =>
  members.map((item) => {
    const columns = item.definition["postgresql:columns"];
    const where = item.definition["postgresql:where"];
    return {
      _tag: "AlterPublicationObjects" as const,
      action: "ADD" as const,
      name: item.publication,
      objects: [
        memberObject(
          {
            ...(Array.isArray(columns) ? { columns: columns as readonly string[] } : {}),
            identity: item.table,
            ...(where === undefined ? {} : { where }),
          },
          hasDescendants(item.table),
        ),
      ],
    };
  });
