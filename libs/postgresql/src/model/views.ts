import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { Constraint, DatabaseView, SchemaValue, TableIdentity } from "@uncutsql/core";
import { compareCodePoints, isRecord, taggedNodes } from "@uncutsql/core/utils";

import type { AlterView } from "../codecs/alter-view.ts";
import type { StorageParameter } from "../codecs/create-table/types.ts";
import type { CreateView } from "../codecs/create-view.ts";
import type { Query } from "../codecs/query/types.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { defaultNamespace, memberOfKey, ownerOption } from "./identity.ts";
import { defaultSyntax } from "./sequences.ts";
import { textParameters, viewParameters } from "./storage-parameters.ts";
import type { ViewParameters } from "./storage-parameters.ts";
import {
  accessMethodOption,
  clusterOnOption,
  defaultTablespace,
  parametersOption,
  storageParameterOf,
  tableClauses,
  tablespaceOption,
} from "./table-options.ts";

/*
 * Views of ADR 0003 Decision 5. `query` is the semantic value of the query AST, which holds no
 * source positions. As for referenced tables of constraints, a table read in FROM (of the query or
 * of a subquery in its expressions) always carries
 * its schema: an unqualified reference resolves to `public`, so the qualified output of
 * `fromDatabaseSchema` maps back to an equal model. Column qualifiers and aliases stay as written.
 */

/**
 * The node with every `TableReference` replaced by `rewrite(reference, cte)`, at any depth: FROM
 * items of the query, of its compound operands, and of the subqueries in its expressions. Only
 * FROM reads a `TableReference`. `cte` is true for a reference without a schema to a name that a
 * `WITH` in scope declares: a CTE sees the CTEs before it (with `RECURSIVE`, all of them), and the
 * query or data statement that holds the `WITH` sees them all. `scope` are names already in scope.
 */
export const rewriteReferences = (
  node: unknown,
  rewrite: (reference: Record<string, unknown>, cte: boolean) => unknown,
  scope: ReadonlySet<string> = new Set(),
): unknown => {
  if (Array.isArray(node)) {
    return node.map((item) => rewriteReferences(item, rewrite, scope));
  }
  if (typeof node !== "object" || node === null) {
    return node;
  }
  const record = node as Record<string, unknown>;
  if (record["_tag"] === "TableReference") {
    return rewrite(
      // `TABLESAMPLE` takes expressions, which may hold subqueries.
      record["sample"] === undefined
        ? record
        : { ...record, sample: rewriteReferences(record["sample"], rewrite, scope) },
      record["schema"] === undefined && typeof record["table"] === "string"
        ? scope.has(record["table"])
        : false,
    );
  }
  const ctes = record["with"];
  if (!Array.isArray(ctes)) {
    return Object.fromEntries(
      Object.entries(record).map(([key, value]) => [key, rewriteReferences(value, rewrite, scope)]),
    );
  }
  const nameOf = (cte: unknown) => (isRecord(cte) ? cte["name"] : undefined);
  const recursive = record["recursive"] === true;
  let inner: ReadonlySet<string> = recursive
    ? new Set([...scope, ...ctes.map(nameOf).filter((name) => typeof name === "string")])
    : scope;
  const rewritten: unknown[] = [];
  for (const cte of ctes) {
    // Without RECURSIVE, a CTE reads the ones before it, not itself.
    rewritten.push(rewriteReferences(cte, rewrite, inner));
    const name = nameOf(cte);
    inner = typeof name === "string" ? new Set([...inner, name]) : inner;
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      key === "with" ? rewritten : rewriteReferences(value, rewrite, inner),
    ]),
  );
};

/**
 * The query with every FROM table reference qualified, subqueries included. A reference to a CTE
 * stays as written: it names no table.
 */
export const resolveQuery = <Node>(query: Node, ctes?: ReadonlySet<string>): Node =>
  rewriteReferences(
    query,
    (reference, cte) =>
      cte || reference["schema"] !== undefined
        ? reference
        : { ...reference, schema: defaultNamespace },
    ctes,
  ) as Node;

/** The statements that write a relation, which a `BEGIN ATOMIC` body may hold. */
export const writingTags = ["Delete", "Insert", "Merge", "Update"] as const;

/**
 * `node` with the target of every data statement in it qualified, at any depth: the statements of
 * a `BEGIN ATOMIC` body and their data-modifying CTEs. The FROM items are {@link resolveQuery}'s.
 */
export const resolveWrites = <Node>(node: Node): Node => {
  if (Array.isArray(node)) {
    return node.map(resolveWrites) as Node;
  }
  if (!isRecord(node)) {
    return node;
  }
  const written = (writingTags as readonly unknown[]).includes(node["_tag"]);
  const children = Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, resolveWrites(value)]),
  );
  return (
    written && node["schema"] === undefined ? { ...children, schema: defaultNamespace } : children
  ) as Node;
};

/**
 * The relations a resolved query reads in FROM, at any depth, and those a data statement of a
 * `BEGIN ATOMIC` body writes (the target is qualified), each once, the read ones in order of
 * appearance. CTE names are not relations.
 */
export const queryRelations = (
  query: unknown,
): readonly { readonly name: string; readonly schema: string }[] => {
  const found = new Map<string, { readonly name: string; readonly schema: string }>();
  rewriteReferences(query, (reference, cte) => {
    if (!cte) {
      const relation = { name: String(reference["table"]), schema: String(reference["schema"]) };
      found.set(JSON.stringify(relation), relation);
    }
    return reference;
  });
  for (const tag of writingTags) {
    for (const written of taggedNodes(query, tag)) {
      const relation = { name: String(written["name"]), schema: String(written["schema"]) };
      found.set(JSON.stringify(relation), relation);
    }
  }
  return [...found.values()];
};

/**
 * The option of a materialized view (ADR 0020 Decision 6). `IF NOT EXISTS` and `WITH [NO] DATA`
 * have no model value.
 */
export const materializedOption = "postgresql:materialized";

/** The view options of ADR 0061 Decision 3.1; a default is absent. */
export const checkOptionKey = "postgresql:checkOption";
const securityBarrierKey = "postgresql:securityBarrier";
const securityInvokerKey = "postgresql:securityInvoker";

/**
 * The statement as PostgreSQL stores it: `CREATE RECURSIVE VIEW v (columns) AS q` is
 * `CREATE VIEW v AS WITH RECURSIVE v (columns) AS (q) SELECT columns FROM v` (Decision 3.4).
 */
export const storedView = (statement: CreateView): CreateView => {
  if (statement.recursive !== true) {
    return statement;
  }
  const { columns = [], recursive: _recursive, ...rest } = statement;
  return {
    ...rest,
    query: {
      _tag: "Query",
      body: {
        _tag: "SelectCore",
        columns: columns.map((column) => ({
          _tag: "ExpressionColumn" as const,
          expression: { _tag: "ColumnReference" as const, column },
        })),
        distinct: false,
        from: { _tag: "TableReference", table: statement.name },
      },
      recursive: true,
      with: [
        {
          _tag: "CommonTableExpression",
          columns,
          name: statement.name,
          query: statement.query,
        },
      ],
    },
  } as CreateView;
};

/**
 * The options of a plain view: the `WITH (…)` list, then a `WITH … CHECK OPTION` as PostgreSQL
 * appends it, checked as PostgreSQL checks them; the refusal when one is wrong.
 */
export const viewOptionsOf = (
  statement: CreateView,
): ViewParameters | { readonly refusal: string } => {
  const check: readonly StorageParameter[] =
    statement.checkOption === undefined
      ? []
      : [
          {
            name: "check_option",
            value: { _tag: "Word", value: statement.checkOption.toLowerCase() },
          },
        ];
  return viewParameters([...(statement.options ?? []), ...check]);
};

/** The option of the view column defaults (Decision 3.5): output column name to its default. */
export const columnDefaultsKey = "postgresql:columnDefaults";

/**
 * The option of the indexes of a materialized view (ADR 0061 Decision 5.2): the view's indexes in
 * the `DatabaseIndex` shape, in the order a table keeps its own; absent when there is none.
 */
export const viewIndexesOption = "postgresql:indexes";

/**
 * The column properties of a materialized view (ADR 0061 Decision 5, Keys (b)): output column name
 * to the property entries (`Storage`, `Compression`, `Statistics`, `Options`) of that column, in
 * the order a table column keeps them; absent when no column has one.
 */
export const columnPropertiesOption = "postgresql:columnProperties";

/** The extensions a view depends on (`indexes.ts` holds the same key for indexes and routines). */
const viewDependsOnKey = "postgresql:dependsOn";

/** The keys a materialized view has besides `postgresql:materialized` and `postgresql:indexes`. */
export const materializedPropertyKeys: ReadonlySet<string> = new Set([
  accessMethodOption,
  clusterOnOption,
  columnPropertiesOption,
  viewDependsOnKey,
  ownerOption,
  parametersOption,
  tablespaceOption,
]);

/** Whether `value` has the shape of the materialized view property `key`. */
const isMaterializedProperty = (key: string, value: unknown): boolean => {
  switch (key) {
    case parametersOption:
    case viewDependsOnKey:
      return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every(
          (item) =>
            typeof item === "string" &&
            item !== "" &&
            (key !== parametersOption || item.includes("=")),
        )
      );
    case columnPropertiesOption:
      return isRecord(value) && Object.keys(value).length > 0;
    case tablespaceOption:
      return typeof value === "string" && value !== "" && value !== defaultTablespace;
    case accessMethodOption:
      return typeof value === "string" && value !== "" && value !== "heap";
    default:
      return typeof value === "string" && value !== "";
  }
};

/** The `USING`, `WITH (…)` and `TABLESPACE` of a materialized view's options, for its `CREATE`. */
const materializedClauses = (
  view: DatabaseView,
): Pick<CreateView, "options" | "tablespace" | "using"> => {
  const { parameters, tablespace, using } = tableClauses(
    isRecord(view.options) ? view.options : {},
  );
  return {
    ...(parameters === undefined ? {} : { options: parameters.map(storageParameterOf) }),
    ...(tablespace === undefined ? {} : { tablespace }),
    ...(using === undefined ? {} : { using }),
  };
};

/** The options of a plain view that `parameters` give; a default is absent. */
const parameterOptions = (parameters: ViewParameters) => ({
  ...(parameters.checkOption === undefined ? {} : { [checkOptionKey]: parameters.checkOption }),
  ...(parameters.securityBarrier === undefined ? {} : { [securityBarrierKey]: true }),
  ...(parameters.securityInvoker === undefined ? {} : { [securityInvokerKey]: true }),
});

/**
 * The view options that stored `reloptions` texts (`name=value`) give, as the model keeps them: a
 * stored `false` reads as absent (Decision 3.1). The driver reads a view this way.
 */
export const viewReloptions = (texts: readonly string[]): Record<string, SchemaValue> => {
  const parameters = textParameters(texts);
  const found = parameters === undefined ? undefined : viewParameters(parameters);
  return found === undefined || "refusal" in found ? {} : parameterOptions(found);
};

/**
 * The options of `view` after `ALTER VIEW … SET (…)`, or with `reset` `RESET (…)`, as
 * `transformRelOptions` and `view_reloptions` do: a `SET` replaces by name and checks the whole
 * list; a `RESET` takes no value, removes by name and checks no name. The options that are not the
 * three view options stay. `checkOption` is the check option the view has afterwards.
 */
export const alteredViewOptions = (
  view: DatabaseView,
  parameters: readonly StorageParameter[],
  reset: boolean,
):
  | {
      readonly checkOption: "cascaded" | "local" | undefined;
      readonly options: Record<string, SchemaValue>;
    }
  | { readonly refusal: string } => {
  const options: Record<string, SchemaValue> = isRecord(view.options)
    ? (view.options as Record<string, SchemaValue>)
    : {};
  const word = (name: string, value: string): StorageParameter => ({
    name,
    value: { _tag: "Word", value },
  });
  const current: readonly StorageParameter[] = [
    ...(options[checkOptionKey] === undefined
      ? []
      : [word("check_option", String(options[checkOptionKey]))]),
    ...(options[securityBarrierKey] === true ? [word("security_barrier", "true")] : []),
    ...(options[securityInvokerKey] === true ? [word("security_invoker", "true")] : []),
  ];
  const named = new Set(
    parameters.flatMap((item) => (item.namespace === undefined ? [item.name] : [])),
  );
  if (reset && parameters.some((item) => item.value !== undefined)) {
    return { refusal: "RESET must not include values for parameters" };
  }
  const found = viewParameters([
    ...current.filter((item) => !named.has(item.name)),
    ...(reset ? [] : parameters),
  ]);
  if ("refusal" in found) {
    return found;
  }
  const kept = Object.fromEntries(
    Object.entries(options).filter(([key]) => !viewOptionKeys.has(key)),
  );
  return { checkOption: found.checkOption, options: { ...kept, ...parameterOptions(found) } };
};

/** The model of a `CREATE VIEW` statement with its resolved identity. */
export const viewModel = (
  statement: CreateView,
  identity: TableIdentity,
  parameters: ViewParameters = {},
): DatabaseView => {
  const options = {
    ...parameterOptions(parameters),
    ...(statement.materialized === true ? { [materializedOption]: true } : {}),
  };
  return {
    ...(statement.columns === undefined ? {} : { columns: statement.columns }),
    identity,
    name: identity.name,
    ...(Object.keys(options).length === 0 ? {} : { options }),
    query: resolveQuery(statement.query) as unknown as SchemaValue,
  };
};

/** The options that `CREATE OR REPLACE VIEW` replaces; the others, such as the owner, stay. */
export const viewOptionKeys: ReadonlySet<string> = new Set([
  checkOptionKey,
  securityBarrierKey,
  securityInvokerKey,
]);

/** One output column of a view, with its type when typed. */
export interface ViewColumn {
  readonly name: string;
  readonly type: DataType | "untyped";
}

/**
 * Why `CREATE OR REPLACE VIEW` cannot replace a view with columns `previous` by one with `next`
 * (`checkViewColumns`, 42P16): the new query keeps the old columns, in order, with the same names
 * and types, and may add columns at the end.
 */
export const replaceViewRefusal = (
  previous: readonly ViewColumn[],
  next: readonly ViewColumn[],
): string | undefined => {
  if (previous.length > next.length) {
    return "cannot drop columns from view";
  }
  for (const [at, old] of previous.entries()) {
    const now = next[at]!;
    if (old.name !== now.name) {
      return `cannot change name of view column "${old.name}" to "${now.name}"`;
    }
    if (
      old.type !== "untyped" &&
      now.type !== "untyped" &&
      dataTypeLabel(old.type) !== dataTypeLabel(now.type)
    ) {
      return `cannot change data type of view column "${old.name}" from ${dataTypeLabel(old.type)} to ${dataTypeLabel(now.type)}`;
    }
  }
  return undefined;
};

/** Whether a view of a model is materialized. */
export const isMaterialized = (view: DatabaseView): boolean =>
  isRecord(view.options) && view.options[materializedOption] === true;

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** Whether a value is the model of a view column default: a `Default` constraint with an expression. */
const isDefault = (value: unknown): boolean =>
  isRecord(value) &&
  value["kind"] === "Default" &&
  isRecord(value["properties"]) &&
  value["properties"]["expression"] !== undefined;

const viewKeys = new Set([
  "columnComments",
  "columns",
  "comment",
  "identity",
  "name",
  "options",
  "query",
]);

/**
 * The `CREATE VIEW` statement of a view, with a qualified name. Unsupported values fail with
 * `EncodeError`; the caller checks that the written statements map back to the model, which
 * refuses unqualified FROM references and any query the codec normalizes.
 */
export const viewSyntax = (
  view: DatabaseView,
  declared: ReadonlySet<string>,
): Effect.Effect<CreateView, EncodeError> =>
  Effect.gen(function* () {
    const identity = isRecord(view) && isRecord(view.identity) ? view.identity : undefined;
    if (
      identity === undefined ||
      Object.keys(view).some((key) => !viewKeys.has(key)) ||
      identity.catalog !== undefined ||
      typeof identity.schema !== "string" ||
      identity.name !== view.name ||
      typeof view.name !== "string"
    ) {
      return yield* refuse(
        "Database model contains a view identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the view name",
      );
    }
    const label = `View ${identity.schema}.${view.name}`;
    const options: unknown = view.options;
    let materialized = isRecord(options) && options[materializedOption] === true;
    const written: StorageParameter[] = [];
    let checkOption: "CASCADED" | "LOCAL" | undefined;
    if (options !== undefined) {
      if (!isRecord(options)) {
        return yield* refuse(`${label} has malformed options`);
      }
      for (const option of Object.keys(options).sort(compareCodePoints)) {
        const value = options[option];
        if (option === checkOptionKey) {
          if (value !== "local" && value !== "cascaded") {
            return yield* refuse(
              `${label} has option ${option} set to ${JSON.stringify(value)}; it is "local" or "cascaded", and absent without a check option`,
            );
          }
          checkOption = value === "local" ? "LOCAL" : "CASCADED";
        } else if (option === ownerOption) {
          // Written by `ALTER VIEW … OWNER TO` after a plain view (`viewDefaultStatements`), by
          // `ALTER MATERIALIZED VIEW … OWNER TO` after a materialized one.
          if (typeof value !== "string" || value === "") {
            return yield* refuse(`${label} has option ${option} that is not a role`);
          }
        } else if (materializedPropertyKeys.has(option)) {
          // Written by `CREATE MATERIALIZED VIEW` and `ALTER MATERIALIZED VIEW`, with the indexes
          // before them; only a materialized view has them (ADR 0061 Decision 5.1).
          if (!materialized || !isMaterializedProperty(option, value)) {
            return yield* refuse(
              `${label} has option ${option} that is not a property of a materialized view`,
            );
          }
        } else if (option === viewIndexesOption) {
          // Written after the view by `viewIndexStatements`; only a materialized view has them.
          if (!Array.isArray(value) || value.length === 0 || !value.every(isRecord)) {
            return yield* refuse(
              `${label} has option ${option} that is not a non-empty list of indexes`,
            );
          }
        } else if (option === columnDefaultsKey) {
          // Written by `ALTER VIEW … ALTER COLUMN … SET DEFAULT`, after the view (`viewDefaults`).
          if (!isRecord(value) || !Object.values(value).every(isDefault)) {
            return yield* refuse(
              `${label} has option ${option} that is not a column default of a plain view`,
            );
          }
        } else if (option === securityBarrierKey || option === securityInvokerKey) {
          if (value !== true) {
            return yield* refuse(
              `${label} has option ${option} set to ${JSON.stringify(value)}; it is true, and absent when off`,
            );
          }
          written.push({
            name: option === securityBarrierKey ? "security_barrier" : "security_invoker",
            value: { _tag: "Word", value: "true" },
          });
        } else if (option === memberOfKey) {
          if (typeof value !== "string" || value === "") {
            return yield* refuse(`${label} has option ${option} that is not an extension name`);
          }
        } else if (option !== materializedOption) {
          // Invariant 2: an option PostgreSQL cannot write is refused, never dropped.
          return yield* refuse(`${label} has option ${option}, which PostgreSQL cannot write`);
        } else if (value !== true) {
          return yield* refuse(
            `${label} has option ${option} set to ${JSON.stringify(value)}; a materialized view has true, and a plain view omits it`,
          );
        } else {
          materialized = true;
        }
      }
      if (!materialized && options[viewIndexesOption] !== undefined) {
        return yield* refuse(
          `${label} is a plain view and has option ${viewIndexesOption}; only a materialized view has indexes`,
        );
      }
      if (
        materialized &&
        (written.length > 0 ||
          checkOption !== undefined ||
          options[columnDefaultsKey] !== undefined)
      ) {
        return yield* refuse(
          `${label} is materialized and has view options PostgreSQL cannot write`,
        );
      }
    }
    if (!declared.has(identity.schema)) {
      return yield* refuse(`${label} is in an undeclared namespace ${identity.schema}`);
    }
    if (
      view.columns !== undefined &&
      (!Array.isArray(view.columns) ||
        view.columns.length === 0 ||
        view.columns.some((column) => typeof column !== "string"))
    ) {
      return yield* refuse(`${label} has a column list unsupported by PostgreSQL`);
    }
    const comments: unknown = view.columnComments;
    if (
      comments !== undefined &&
      (!isRecord(comments) || Object.values(comments).some((text) => typeof text !== "string"))
    ) {
      return yield* refuse(`${label} has malformed column comments`);
    }
    if (!isRecord(view.query) || view.query["_tag"] !== "Query") {
      return yield* refuse(`${label} has a query unsupported by PostgreSQL`);
    }
    return {
      _tag: "CreateView" as const,
      ...(view.columns === undefined ? {} : { columns: view.columns }),
      ...(checkOption === undefined ? {} : { checkOption }),
      ...(materialized ? { materialized: true as const } : {}),
      name: view.name,
      ...(materialized
        ? materializedClauses(view)
        : written.length === 0
          ? {}
          : { options: written }),
      query: view.query as unknown as Query,
      schema: identity.schema,
    };
  });

/** The column defaults of a view, by output column name, as the model keeps them. */
export const viewDefaults = (view: DatabaseView): Readonly<Record<string, Constraint>> => {
  const found = isRecord(view.options) ? view.options[columnDefaultsKey] : undefined;
  return isRecord(found) ? (found as unknown as Readonly<Record<string, Constraint>>) : {};
};

/** `ALTER VIEW … ALTER COLUMN … SET DEFAULT` for one column of a view. */
export const setViewDefault = (
  identity: TableIdentity,
  column: string,
  constraint: Constraint,
): AlterView => ({
  _tag: "AlterView",
  action: {
    _tag: "SetDefault",
    column,
    expression: defaultSyntax(constraint.properties["expression"]),
  },
  name: identity.name,
  schema: identity.schema ?? defaultNamespace,
});

/** `ALTER VIEW … ALTER COLUMN … DROP DEFAULT` for one column of a view. */
export const dropViewDefault = (identity: TableIdentity, column: string): AlterView => ({
  _tag: "AlterView",
  action: { _tag: "DropDefault", column },
  name: identity.name,
  schema: identity.schema ?? defaultNamespace,
});

/** `ALTER VIEW … OWNER TO` the role of a view; `CURRENT_USER` returns to the running role. */
export const setViewOwner = (identity: TableIdentity, role: string): AlterView => ({
  _tag: "AlterView",
  action: { _tag: "OwnerTo", role },
  name: identity.name,
  schema: identity.schema ?? defaultNamespace,
});

/** The role a view records as its owner, or `undefined` for the running role. */
export const viewOwner = (view: DatabaseView): string | undefined => {
  const role = isRecord(view.options) ? view.options[ownerOption] : undefined;
  return typeof role === "string" ? role : undefined;
};

/** The statements that follow the `CREATE VIEW` of a view: its owner, then its column defaults. */
export const viewDefaultStatements = (view: DatabaseView): readonly AlterView[] => [
  ...(viewOwner(view) === undefined || isMaterialized(view)
    ? []
    : [setViewOwner(view.identity, viewOwner(view)!)]),
  ...viewColumnStatements(view),
];

const viewColumnStatements = (view: DatabaseView): readonly AlterView[] =>
  Object.entries(viewDefaults(view))
    .sort(([left], [right]) => compareCodePoints(left, right))
    .map(([column, constraint]) => setViewDefault(view.identity, column, constraint));
