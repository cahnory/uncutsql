// The rule rewrite of `INSERT`, `UPDATE` and `DELETE` (ADR 0061 Decisions 11.3 and 11.4), as
// PostgreSQL builds it in `RewriteQuery`, `fireRules` and `rewriteRuleAction` (rewriteHandler.c,
// REL_18_7):
//
// - The enabled rules for the statement's event on the written relation fire in name order. `ALSO`
//   adds its actions, an unconditional `INSTEAD` drops the statement, a conditional `INSTEAD` adds
//   its actions under the condition and keeps the statement under `(condition) IS NOT TRUE`
//   (`AddInvertedQual`), and `NOTHING` adds no action.
// - An action takes the statement's rows: `OLD` and `NEW` become derived tables over what the
//   statement reads, joined to the action as PostgreSQL adds the statement's join tree to it, and
//   its `WHERE` takes the rule's condition. An `INSERT`'s `NEW` is its rows, omitted columns holding
//   their defaults (`rewriteTargetListIU`). An `UPDATE` or `DELETE`'s `OLD` is the target rows its
//   `FROM` or `USING` and `WHERE` select; an `UPDATE`'s `NEW` is extra columns of the same derived
//   table, so the target is joined once. The target is joined only when the action, the condition
//   or the statement's `WHERE` reads it (`keeporig`).
// - An `INSERT` runs before its actions, an `UPDATE` or `DELETE` after them. Each action is
//   rewritten again by the rules of the relation it writes; an event already being rewritten on
//   the same relation is PostgreSQL's infinite recursion (42P17).
// - PostgreSQL's refusals (ADR 0061 Decision 11.5): `RETURNING` that no unconditional `INSTEAD` rule
//   with `RETURNING` answers, `ON CONFLICT` on a relation with `INSERT` rules that act or any
//   `UPDATE` rule, `MERGE` on a relation with rules, a `WITH` on a statement rewritten into
//   several queries, and a data-modifying `WITH` part that is not rewritten into exactly one query.
// - A query that cannot be built exactly (a partial or row-subquery assignment, a column whose
//   default is not an expression, a whole-row reference to an `UPDATE`'s rows) is marked `opaque`:
//   its flows get opaque rows and values.
import { tableKey } from "@uncutsql/core";
import type { DataStatementPart, DataStatementSet, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Delete, Update, Value } from "../codecs/data-statements.ts";
import { assignedColumns } from "../codecs/data-statements.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type {
  DerivedTable,
  FromItem,
  Query,
  SelectCore,
  TableExpression,
  TableReference,
  WithClause,
} from "../codecs/query/types.ts";
import { isCteWrite } from "../codecs/query/types.ts";
import type { Insert, QueryStatement } from "../codecs/session-data.ts";
import type { Structure } from "./alterations.ts";
import { columnsOf } from "./alterations.ts";
import { declaredCalls, qualified, resolveDataStatement } from "./data-resolution.ts";
import type { DataFacts, DataResolution, DataStatement, ReplicaWrite } from "./data-resolution.ts";
import { conjunction } from "./derived-tables.ts";
import { relationIdentity } from "./identity.ts";
import { mapChildren, partCtes, tableBodyCore } from "./query-nodes.ts";
import { firingRules, firingRulesOfAnyEvent, hasRuleFor, ruleDefinitionOf } from "./rules.ts";
import type { Temporaries } from "./temporary-tables.ts";
import { writtenViewColumns } from "./view-writes.ts";
import { viewDefaults } from "./views.ts";

/** A statement a rule rewrites. */
export type RuleWrite = Delete | Insert | Update;

/** A query of a rewrite. */
export type RewrittenStatement = QueryStatement | RuleWrite;

/** The kind of rule that made a query (`querySource`); a query of the statement itself has none. */
type Origin = "also" | "conditional" | "instead";

export interface RewrittenQuery {
  /** Set when the query could not be built exactly: its rows and values are opaque. */
  readonly opaque?: true;
  readonly origin?: Origin;
  readonly statement: RewrittenStatement;
}

/** A `NOTIFY` action: PostgreSQL's utility query, which gives no flow. */
interface Notification {
  readonly notify: true;
  readonly origin: Origin;
}

type Entry = Notification | RewrittenQuery;

const isNotification = (entry: Entry): entry is Notification => "notify" in entry;

export type RuleRewrite =
  /** The queries PostgreSQL runs, in its order; `entries` also holds the `NOTIFY` ones. */
  | {
      readonly _tag: "Rewritten";
      readonly entries: readonly Entry[];
      readonly queries: readonly RewrittenQuery[];
    }
  /** PostgreSQL refuses the statement (0A000, 42P17), in its words. */
  | { readonly _tag: "Refused"; readonly identity: TableIdentity; readonly reason: string };

type Event = "delete" | "insert" | "update";

const rowTags = new Set(["AllColumns", "ColumnReference", "WholeRowReference"]);

const rowOf = (node: unknown): "new" | "old" | undefined =>
  isRecord(node) &&
  rowTags.has(node["_tag"] as string) &&
  node["schema"] === undefined &&
  (node["table"] === "old" || node["table"] === "new")
    ? (node["table"] as "new" | "old")
    : undefined;

/** `node` with each reference to `OLD` or `NEW` replaced; an action's `RETURNING` is left out. */
const replaceRows = (
  node: unknown,
  replace: (reference: Record<string, unknown>, row: "new" | "old") => unknown,
): unknown => {
  const row = rowOf(node);
  return row === undefined
    ? mapChildren(node, (item, key) => (key === "returning" ? item : replaceRows(item, replace)))
    : replace(node as Record<string, unknown>, row);
};

const readsRows = (node: unknown, rows: readonly ("new" | "old")[]): boolean => {
  let found = false;
  replaceRows(node, (reference, row) => {
    found ||= rows.includes(row);
    return reference;
  });
  return found;
};

const reference = (table: string, column: string): Expression => ({
  _tag: "ColumnReference",
  column,
  table,
});
const nullValue: Expression = { _tag: "NullLiteral" } as Expression;
const select = (columns: readonly Expression[], from?: FromItem, where?: Expression): Query => ({
  _tag: "Query",
  body: {
    _tag: "SelectCore",
    columns: columns.map((expression) => ({ _tag: "ExpressionColumn", expression })),
    distinct: false,
    ...(from === undefined ? {} : { from }),
    ...(where === undefined ? {} : { where }),
  },
});
const derived = (query: Query, alias: string, columnAliases: readonly string[]): DerivedTable => ({
  _tag: "DerivedTable",
  alias,
  ...(columnAliases.length === 0 ? {} : { columnAliases }),
  query,
});
const valuesAlias = "*VALUES*";
/** `VALUES` rows as a `FROM` item, with the expressions that read their columns. */
const valuesItem = (rows: readonly (readonly Expression[])[]) => ({
  columns: (rows[0] ?? []).map((_, at) => reference(valuesAlias, `column${at + 1}`)),
  item: derived(
    { _tag: "Query", body: { _tag: "ValuesBody", rows } },
    valuesAlias,
    (rows[0] ?? []).map((_, at) => `column${at + 1}`),
  ),
});

/** What a column an `INSERT` omits holds; `exact` false when no expression says it. */
type Filled = { readonly exact: boolean; readonly expression: Expression };

interface Target {
  readonly filled: (column: string) => Filled;
  readonly identity: TableIdentity;
  readonly names: readonly string[];
}

const targetOf = (state: Structure, identity: TableIdentity): Target | undefined => {
  const key = tableKey(identity);
  const table = state.relations.get(key);
  if (table !== undefined) {
    return {
      filled: (name) => {
        const column = table.columns.find((item) => item.name === name);
        const kinds = new Set(column?.constraints.map((item) => item.kind));
        const found = column?.constraints.find((item) => item.kind === "Default");
        if (found !== undefined) {
          return {
            exact: true,
            expression: found.properties["expression"] as unknown as Expression,
          };
        }
        // An identity column takes its sequence's next value; a domain may have a default.
        const plain =
          !kinds.has("Identity") &&
          (column?.dataType as { readonly kind?: string } | undefined)?.kind !== "domain";
        return { exact: plain, expression: nullValue };
      },
      identity,
      names: table.columns.map((column) => column.name),
    };
  }
  const view = state.views.get(key);
  const names = view && writtenViewColumns(state, columnsOf(state), identity);
  if (view === undefined || names === undefined) {
    return undefined;
  }
  // A view column holds its own default only: the base default comes with the automatic update.
  const defaults = viewDefaults(view);
  return {
    filled: (name) => ({
      exact: true,
      expression:
        (defaults[name]?.properties["expression"] as unknown as Expression | undefined) ??
        nullValue,
    }),
    identity,
    names,
  };
};

/** What the actions of a rule read the statement's rows by. */
interface Rows {
  /** `OLD` and `NEW` read in the action's scope. */
  readonly inAction: (node: unknown) => unknown;
  /** Whether reading `rows` is not exact. */
  readonly inexact: (rows: readonly ("new" | "old")[]) => boolean;
  /** `OLD` and `NEW` read in the statement's scope, for the condition the statement keeps. */
  readonly inStatement: (node: unknown) => unknown;
  /** Whether the statement's own `WHERE` reads the target. */
  readonly keeps: boolean;
  /** The columns an `INSERT` assigns. */
  readonly listed?: readonly string[];
  /** The rows as a `FROM` item, when an action or the condition needs them. */
  readonly source: (needed: boolean) => TableExpression | undefined;
  /** What the original's own `WHERE` adds to an action, when the source does not hold it. */
  readonly where?: Expression;
}

const insertRows = (statement: Insert, target: Target): Rows => {
  const { names } = target;
  let inexact = statement.columns?.some((column) => column.path !== undefined) === true;
  const valued = (value: Value, name: string): Expression => {
    if (value._tag !== "DefaultValue") {
      return value;
    }
    const filled = target.filled(name);
    inexact ||= !filled.exact;
    return filled.expression;
  };
  const omitted = (name: string): Expression => {
    const filled = target.filled(name);
    inexact ||= !filled.exact;
    return filled.expression;
  };
  const core = statement.query === undefined ? undefined : selectCoreOf(statement.query);
  const width =
    statement.values?.[0]?.length ??
    (core?.columns.every((column) => column._tag === "ExpressionColumn") === true
      ? core.columns.length
      : undefined);
  if (statement.query !== undefined && width === undefined && statement.columns === undefined) {
    inexact = true;
  }
  const listed =
    statement.defaultValues === true
      ? []
      : (statement.columns?.map(({ column }) => column) ?? names.slice(0, width));
  const row = (at: (index: number, name: string) => Expression) =>
    names.map((name) => {
      const index = listed.indexOf(name);
      return index === -1 ? omitted(name) : at(index, name);
    });
  const rows = statement.values?.map((values) =>
    row((index, name) => valued(values[index]!, name)),
  );
  // One row is a `SELECT` without `FROM`, whose values the lowering places where they are read.
  const query: Query =
    rows !== undefined
      ? rows.length === 1
        ? select(rows[0]!)
        : { _tag: "Query", body: { _tag: "ValuesBody", rows } }
      : statement.query !== undefined
        ? select(
            row((index) => reference("*SELECT*", listed[index]!)),
            derived(statement.query, "*SELECT*", listed),
          )
        : { _tag: "Query", body: { _tag: "ValuesBody", rows: [row(() => nullValue)] } };
  const source = derived(query, "new", names);
  // A `VALUES` list of one row joins nothing: `NEW` is replaced by its values
  // (`ReplaceVarsFromTargetList`).
  const single = rows?.length === 1 ? rows[0]! : undefined;
  const substituted = (node: unknown) =>
    single === undefined
      ? node
      : replaceRows(node, (found, row) => {
          const at = names.indexOf(found["column"] as string);
          if (row === "new" && found["_tag"] === "ColumnReference" && at !== -1) {
            return single[at];
          }
          inexact ||= row === "new";
          return found;
        });
  return {
    inAction: substituted,
    inexact: (read) => inexact && read.includes("new"),
    inStatement: substituted,
    keeps: false,
    listed,
    source: () => (single === undefined ? source : undefined),
  };
};

const selectCoreOf = (query: Query): SelectCore | undefined =>
  query.body._tag === "SelectCore"
    ? query.body
    : query.body._tag === "TableBody"
      ? (tableBodyCore(query.body) as SelectCore)
      : undefined;

/** Whether a statement's `WHERE` reads its target: a qualified or bare reference to a column. */
const readsTarget = (node: unknown, qualifier: string, names: readonly string[]): boolean => {
  if (Array.isArray(node)) {
    return node.some((item) => readsTarget(item, qualifier, names));
  }
  if (!isRecord(node)) {
    return false;
  }
  if (rowTags.has(node["_tag"] as string)) {
    return node["table"] === undefined
      ? node["_tag"] !== "ColumnReference" || names.includes(node["column"] as string)
      : node["table"] === qualifier;
  }
  return Object.values(node).some((item) => readsTarget(item, qualifier, names));
};

/** `NEW` of an `UPDATE`, as columns of `OLD` that no column of the target can be named. */
const newColumn = (name: string) => `new.${name}`;

const changeRows = (statement: Delete | Update, target: Target): Rows => {
  const { names } = target;
  const qualifier = statement.alias ?? statement.name;
  const reference_: TableReference = {
    _tag: "TableReference",
    table: statement.name,
    ...(statement.schema === undefined ? {} : { schema: statement.schema }),
    ...(statement.alias === undefined ? {} : { alias: statement.alias }),
    ...(statement.only === true ? { only: true as const } : {}),
  };
  const others = statement._tag === "Update" ? statement.from : statement.using;
  let inexact = false;
  const assigned = new Map<string, Expression>();
  if (statement._tag === "Update") {
    for (const item of assignedColumns(statement.assignments)) {
      if (item.path !== undefined || item.fromQuery === true) {
        inexact = true;
        continue;
      }
      if (item.value._tag === "DefaultValue") {
        const filled = target.filled(item.column);
        inexact ||= !filled.exact;
        assigned.set(item.column, filled.expression);
      } else {
        assigned.set(item.column, item.value);
      }
    }
  }
  const newOf = (name: string) => assigned.get(name) ?? reference(qualifier, name);
  const updating = statement._tag === "Update";
  const items = (own: FromItem | undefined): readonly TableExpression[] =>
    own === undefined ? [] : own._tag === "FromList" ? own.items : [own];
  const joined = [reference_, ...items(others)];
  const from: FromItem = joined.length === 1 ? reference_ : { _tag: "FromList", items: joined };
  const old = derived(
    select(
      [...names.map((name) => reference(qualifier, name)), ...(updating ? names.map(newOf) : [])],
      from,
      statement.where,
    ),
    "old",
    [...names, ...(updating ? names.map(newColumn) : [])],
  );
  const keeps = statement.where !== undefined && readsTarget(statement.where, qualifier, names);
  const rest = items(others);
  // Without the target, the action joins the statement's other items under its `WHERE`.
  const unkept: TableExpression | undefined =
    rest.length === 0
      ? undefined
      : derived(
          select(
            [{ _tag: "NumericLiteral", value: "1" }],
            rest.length === 1 ? rest[0] : { _tag: "FromList", items: rest },
            statement.where,
          ),
          "*FROM*",
          [],
        );
  return {
    inAction: (node) =>
      replaceRows(node, (found, row) => {
        if (found["_tag"] !== "ColumnReference") {
          inexact ||= updating;
          return row === "new" ? { ...found, table: "old" } : found;
        }
        return row === "new"
          ? { ...found, column: newColumn(found["column"] as string), table: "old" }
          : found;
      }),
    inexact: () => inexact,
    inStatement: (node) =>
      replaceRows(node, (found, row) =>
        found["_tag"] === "ColumnReference" && row === "new"
          ? newOf(found["column"] as string)
          : { ...found, table: qualifier },
      ),
    keeps,
    source: (needed) => (needed || keeps ? old : unkept),
    ...(keeps || rest.length > 0 || statement.where === undefined
      ? {}
      : { where: statement.where }),
  };
};

/** `items` joined to `own`, the statement's items first, as `rewriteRuleAction` joins them. */
const joinedTo = (source: TableExpression, own: FromItem | undefined): FromItem =>
  own === undefined
    ? source
    : { _tag: "FromList", items: [source, ...(own._tag === "FromList" ? own.items : [own])] };

/** A query with the statement's rows joined and `condition` added; `undefined` when it cannot be. */
const injectedQuery = (
  query: Query,
  source: TableExpression | undefined,
  condition: Expression | undefined,
): Query | undefined => {
  const core =
    query.body._tag === "ValuesBody" && source !== undefined
      ? (() => {
          const { columns, item } = valuesItem(query.body.rows);
          return select(columns, item).body as SelectCore;
        })()
      : selectCoreOf(query);
  if (core === undefined) {
    return source === undefined && condition === undefined ? query : undefined;
  }
  return {
    ...query,
    body: {
      ...core,
      ...(source === undefined ? {} : { from: joinedTo(source, core.from) }),
      ...(conjunction(core.where, condition) === undefined
        ? {}
        : { where: conjunction(core.where, condition)! }),
    },
  };
};

/** An action with the statement's rows joined and `condition` added. */
const injected = (
  action: RewrittenStatement,
  source: TableExpression | undefined,
  condition: Expression | undefined,
): { readonly exact: boolean; readonly statement: RewrittenStatement } => {
  if (source === undefined && condition === undefined) {
    return { exact: true, statement: action };
  }
  switch (action._tag) {
    case "Update": {
      const where = conjunction(action.where, condition);
      return {
        exact: true,
        statement: {
          ...action,
          ...(source === undefined ? {} : { from: joinedTo(source, action.from) }),
          ...(where === undefined ? {} : { where }),
        },
      };
    }
    case "Delete": {
      const where = conjunction(action.where, condition);
      return {
        exact: true,
        statement: {
          ...action,
          ...(source === undefined ? {} : { using: joinedTo(source, action.using) }),
          ...(where === undefined ? {} : { where }),
        },
      };
    }
    case "QueryStatement": {
      const query = injectedQuery(action.query, source, condition);
      return query === undefined
        ? { exact: false, statement: action }
        : { exact: true, statement: { ...action, query } };
    }
    case "Insert": {
      const { values, ...rest } = action;
      if (values !== undefined) {
        const defaulted = values.some((row) => row.some((value) => value._tag === "DefaultValue"));
        const rows = values.map((row) =>
          row.map((value) => (value._tag === "DefaultValue" ? nullValue : value)),
        );
        const query =
          rows.length === 1
            ? select(rows[0]!, source, condition)
            : (() => {
                const { columns, item } = valuesItem(rows);
                return select(
                  columns,
                  source === undefined ? item : joinedTo(source, item),
                  condition,
                );
              })();
        return { exact: !defaulted, statement: { ...rest, query } };
      }
      const query = action.query && injectedQuery(action.query, source, condition);
      return query === undefined
        ? { exact: false, statement: action }
        : { exact: true, statement: { ...action, query } };
    }
  }
};

/** Every table and column of the sets, each once. */
const union = (sets: readonly DataStatementSet[]): DataStatementSet => {
  if (sets.some((set) => set === "every table")) {
    return "every table";
  }
  const found = sets as readonly Exclude<DataStatementSet, "every table">[];
  const once = <A>(items: readonly A[], key: (item: A) => string) => [
    ...new Map(items.map((item) => [key(item), item])).values(),
  ];
  return {
    columns: once(
      found.flatMap((set) => set.columns),
      ({ column, table }) => JSON.stringify([tableKey(table), column]),
    ),
    tables: once(
      found.flatMap((set) => set.tables),
      tableKey,
    ),
  };
};

/** The queries the rules rewrite `statement` into, or its data-modifying parts into; none without a rule. */
const rewrittenQueries = (
  state: Structure,
  temporaries: Temporaries,
  statement: DataStatement,
): readonly RewrittenStatement[] => {
  const rewrite =
    statement._tag === "Delete" || statement._tag === "Insert" || statement._tag === "Update"
      ? ruleRewrite(state, qualified(statement, temporaries))
      : undefined;
  const inParts = partsRewrite(state, temporaries, statement);
  return [
    ...(rewrite?._tag === "Rewritten" ? rewrite.queries.map(({ statement: query }) => query) : []),
    ...(inParts?._tag === "Rewritten"
      ? [...inParts.parts.values()].flatMap((found) => found.map(({ statement: query }) => query))
      : []),
  ];
};

/**
 * The updates and deletes that PostgreSQL runs for `statement` after its rules (ADR 0073 Decision
 * 11.4): those of the queries the rules rewrite it into, else its own, and those of the bodies of
 * the declared functions it calls, where replay knows them (`BEGIN ATOMIC`), recursively.
 */
export const replicaWritesOf = (
  state: Structure,
  temporaries: Temporaries,
  statement: DataStatement,
  own: DataResolution,
  verb: string,
): readonly ReplicaWrite[] => {
  const rewritten = rewrittenQueries(state, temporaries, statement);
  const resolved =
    rewritten.length === 0
      ? [own]
      : rewritten.map((query) => resolveDataStatement(state, temporaries, query));
  const writes: ReplicaWrite[] = [
    ...(rewritten.length === 0 || statement._tag === "QueryStatement" ? own.replicaWrites : []),
    ...(rewritten.length === 0 ? [] : resolved.flatMap((item) => item.replicaWrites)),
  ];
  const seen = new Set<string>();
  const through = (calls: unknown) => {
    for (const fn of declaredCalls(calls, state)) {
      const key = `${fn.identity.schema}.${fn.name}(${JSON.stringify(fn.signature)})`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const body = fn.definition["atomicBody"] ?? fn.definition["returnBody"];
      const label = `${fn.identity.schema}.${fn.name}`;
      for (const item of Array.isArray(body) ? body : [body]) {
        const inner =
          isRecord(item) &&
          (item["_tag"] === "Delete" ||
            item["_tag"] === "Insert" ||
            item["_tag"] === "Merge" ||
            item["_tag"] === "Update" ||
            item["_tag"] === "QueryStatement")
            ? resolveDataStatement(state, temporaries, item as unknown as DataStatement)
            : undefined;
        for (const found of inner?.replicaWrites ?? []) {
          writes.push({ ...found, verb: `${verb}: function ${label} runs ${found.verb}` });
        }
        through(inner?.calls ?? item);
      }
    }
  };
  through(resolved.map((item) => item.calls));
  return writes;
};

/**
 * What a statement its rules rewrite reads and writes (ADR 0061 Decision 11.4): what every query of
 * the rewrite reads and writes, those of its data-modifying `WITH` parts included; the writes
 * other than the statement's own are its parts, as those of a data-modifying `WITH` are. `facts` are
 * the statement's own, kept for what the rules do not replace (a writes set larger than PostgreSQL's
 * is sound).
 */
export const rewrittenFacts = (
  state: Structure,
  temporaries: Temporaries,
  statement: DataStatement,
  facts: DataFacts,
): DataFacts => {
  const own = (query: RewrittenStatement) =>
    query._tag !== "QueryStatement" &&
    query._tag === statement._tag &&
    facts.target !== undefined &&
    tableKey(relationIdentity(query.schema, query.name)) === tableKey(facts.target);
  const queries = rewrittenQueries(state, temporaries, statement);
  if (queries.length === 0) {
    return facts;
  }
  const resolved = queries.map((query) => ({
    facts: resolveDataStatement(state, temporaries, query).facts,
    query,
  }));
  const parts = resolved.flatMap(({ facts: found, query }): readonly DataStatementPart[] =>
    query._tag === "QueryStatement" || own(query) || found.kind === "query" || found.kind === "lock"
      ? []
      : [
          {
            kind: found.kind,
            overwrites: found.overwrites,
            ...(found.target === undefined ? {} : { target: found.target }),
          },
        ],
  );
  const all = [...(facts.parts ?? []), ...parts];
  return {
    ...facts,
    reads: union([facts.reads, ...resolved.map(({ facts: found }) => found.reads)]),
    writes: union([facts.writes, ...resolved.map(({ facts: found }) => found.writes)]),
    ...(all.length === 0 ? {} : { parts: all }),
  };
};

/** `statement` with the CTEs of `from` before its own. */
const withCtes = (statement: RewrittenStatement, from: WithClause): RewrittenStatement => {
  const shared = (own: WithClause): WithClause => ({
    ...(from.recursive === true || own.recursive === true ? { recursive: true as const } : {}),
    with: [...(from.with ?? []), ...(own.with ?? [])],
  });
  return statement._tag === "QueryStatement"
    ? { ...statement, query: { ...statement.query, ...shared(statement.query) } }
    : { ...statement, ...shared(statement) };
};

const sentence = (message: string, hint: string) => `${message}. ${hint}`;

/** Whether a rule action has a `RETURNING`. */
const hasReturning = (action: unknown): boolean =>
  isRecord(action) && action["returning"] !== undefined;

/**
 * The queries PostgreSQL runs for `statement`, its table names qualified; `undefined` when no rule
 * changes it. A refusal is PostgreSQL's, in its words (ADR 0061 Decision 11.5).
 */
export const ruleRewrite = (state: Structure, statement: RuleWrite): RuleRewrite | undefined => {
  type Stopped = Exclude<RuleRewrite, { readonly _tag: "Rewritten" }>;
  const rewrite = (
    query: RuleWrite,
    events: readonly string[],
    inexact: boolean,
    origin?: Origin,
  ): readonly Entry[] | Stopped => {
    const identity = relationIdentity(query.schema, query.name);
    const event = query._tag.toLowerCase() as Event;
    const fired = firingRules(state, identity, event);
    const refuse = (reason: string): Stopped => ({ _tag: "Refused", identity, reason });
    const name = JSON.stringify(identity.name);
    const verb = event.toUpperCase();
    // `RewriteQuery`: an `INSTEAD` rule, conditional or not, drops the statement, so a `RETURNING`
    // needs the `RETURNING` of an unconditional one.
    if (
      query.returning !== undefined &&
      fired.some((rule) => ruleDefinitionOf(rule).instead === true) &&
      !fired.some(
        (rule) =>
          ruleDefinitionOf(rule).instead === true &&
          ruleDefinitionOf(rule).where === undefined &&
          ruleDefinitionOf(rule).actions.some(hasReturning),
      )
    ) {
      return refuse(
        sentence(
          `cannot perform ${verb} RETURNING on relation ${name}`,
          `You need an unconditional ON ${verb} DO INSTEAD rule with a RETURNING clause.`,
        ),
      );
    }
    // `ON CONFLICT` refuses the rules that act (a `NOTIFY` too) and every `UPDATE` rule, whatever its
    // state; a view is updated automatically unless a rule acts.
    if (
      query._tag === "Insert" &&
      query.onConflict !== undefined &&
      (fired.some((rule) => ruleDefinitionOf(rule).actions.length > 0) ||
        (!state.views.has(tableKey(identity)) && hasRuleFor(state.rules, identity, "update")))
    ) {
      return refuse(
        "INSERT with ON CONFLICT clause cannot be used with table that has INSERT or UPDATE rules",
      );
    }
    const own: RewrittenQuery = {
      statement: query,
      ...(origin === undefined ? {} : { origin }),
      ...(inexact ? { opaque: true as const } : {}),
    };
    if (fired.length === 0) {
      return [own];
    }
    const key = `${tableKey(identity)}\u0000${event}`;
    if (events.includes(key)) {
      return refuse(`infinite recursion detected in rules for relation ${name}`);
    }
    const target = targetOf(state, identity);
    if (target === undefined) {
      // A view whose columns are not known: nothing is built exactly.
      return [{ opaque: true, statement: query }];
    }
    const rows = query._tag === "Insert" ? insertRows(query, target) : changeRows(query, target);
    const products: Entry[] = [];
    let kept: RuleWrite | undefined = query;
    let keptInexact = inexact;
    // The statement's `RETURNING` becomes the first one an unconditional `INSTEAD` rule has.
    let returned = query.returning === undefined;
    for (const rule of fired) {
      const { actions, instead, where } = ruleDefinitionOf(rule);
      const made: Origin =
        instead === true ? (where === undefined ? "instead" : "conditional") : "also";
      for (const action of actions) {
        if (!isRecord(action)) {
          continue;
        }
        if (action["_tag"] === "Notify") {
          products.push({ notify: true, origin: made });
          continue;
        }
        const { returning, ...written } = action as unknown as RuleWrite;
        const reads = readsRows([written, where], ["old", "new"]);
        const condition = where === undefined ? undefined : (rows.inAction(where) as Expression);
        const built = injected(
          rows.inAction(written) as RewrittenStatement,
          rows.source(reads),
          conjunction(rows.where, condition),
        );
        const answers = !returned && made === "instead" && returning !== undefined;
        returned ||= answers;
        const answering =
          answers && built.statement._tag !== "QueryStatement"
            ? { ...built.statement, returning }
            : built.statement;
        // The action takes the statement's CTEs (`rewriteRuleAction`).
        const statement = query.with === undefined ? answering : withCtes(answering, query);
        const opaque =
          inexact ||
          !built.exact ||
          rows.inexact(
            (["old", "new"] as const).filter((row) => readsRows([written, where], [row])),
          );
        products.push({
          origin: made,
          statement,
          ...(opaque ? { opaque: true as const } : {}),
        });
      }
      if (instead === true) {
        if (where === undefined) {
          kept = undefined;
        } else if (kept !== undefined) {
          kept = keptUnder(kept, rows, where);
          keptInexact ||=
            rows.inexact(readsRows(where, ["new"]) ? ["new"] : ["old"]) ||
            (query._tag === "Insert" && (rows.listed ?? []).length === 0);
        }
      }
    }
    const rewritten: Entry[] = [];
    for (const product of products) {
      if (isNotification(product) || product.statement._tag === "QueryStatement") {
        rewritten.push(product);
        continue;
      }
      const found = rewrite(
        product.statement,
        [...events, key],
        product.opaque === true,
        product.origin,
      );
      if ("_tag" in found) {
        return found;
      }
      rewritten.push(...found);
    }
    const original: RewrittenQuery = {
      statement: kept ?? query,
      ...(origin === undefined ? {} : { origin }),
      ...(keptInexact ? { opaque: true as const } : {}),
    };
    const result =
      kept === undefined
        ? rewritten
        : query._tag === "Insert"
          ? [original, ...rewritten]
          : [...rewritten, original];
    // The statement's CTEs are copied into every query, so they cannot be evaluated once.
    if (
      (query.with?.length ?? 0) > 0 &&
      result.filter((entry) => !isNotification(entry)).length > 1
    ) {
      return refuse(
        "WITH cannot be used in a query that is rewritten by rules into multiple queries",
      );
    }
    return result;
  };
  const found = rewrite(statement, [], false);
  if ("_tag" in found) {
    return found;
  }
  const queries = found.filter((entry): entry is RewrittenQuery => !isNotification(entry));
  return found.length === 1 && queries[0]?.statement === statement
    ? undefined
    : { _tag: "Rewritten", entries: found, queries };
};

/** `MERGE` on a relation with rules that fire: PostgreSQL refuses it (`RewriteQuery`). */
const mergeRefusal = (
  state: Structure,
  merge: { name: string; schema?: string },
): RuleRewrite | undefined => {
  const identity = relationIdentity(merge.schema, merge.name);
  return firingRulesOfAnyEvent(state, identity).length === 0
    ? undefined
    : {
        _tag: "Refused",
        identity,
        reason: `cannot execute MERGE on relation ${JSON.stringify(identity.name)}. MERGE is not supported for relations with rules.`,
      };
};

export type PartsRewrite =
  | Extract<RuleRewrite, { readonly _tag: "Refused" }>
  | {
      readonly _tag: "Rewritten";
      /** The queries a data-modifying `WITH` part is rewritten into, by its position, when a rule changes it. */
      readonly parts: ReadonlyMap<number, readonly RewrittenQuery[]>;
      /** Whether such a part had a `RETURNING`, which its rule's replaces. */
      readonly returning: boolean;
    };

/** Why PostgreSQL refuses a rewrite into several queries where `where` takes one. */
const partMessage = (
  origins: readonly (Origin | undefined)[],
  where = "data-modifying statements in WITH",
): string => {
  const first = origins.find((origin) => origin === "conditional" || origin === "also");
  const rules =
    first === "conditional"
      ? "conditional DO INSTEAD"
      : first === "also"
        ? "DO ALSO"
        : "multi-statement DO INSTEAD";
  return `${rules} rules are not supported for ${where}`;
};

/**
 * Why PostgreSQL refuses `COPY (statement) TO` for what rules make of it (`BeginCopyTo`): it
 * takes exactly one query, and no utility.
 */
export const copyRuleRefusal = (
  state: Structure,
  temporaries: Temporaries,
  statement: DataStatement,
): string | undefined => {
  const own = qualified(statement, temporaries);
  if (own._tag !== "Delete" && own._tag !== "Insert" && own._tag !== "Update") {
    return undefined;
  }
  const found = ruleRewrite(state, own);
  if (found?._tag !== "Rewritten") {
    return undefined;
  }
  const [only] = found.entries;
  if (only === undefined) {
    return "DO INSTEAD NOTHING rules are not supported for COPY";
  }
  if (found.entries.length > 1) {
    return partMessage(
      found.entries.map((entry) => entry.origin),
      "COPY",
    );
  }
  return isNotification(only) ? "COPY query must not be a utility command" : undefined;
};

/**
 * What rules do to the data-modifying `WITH` parts of `statement` (`RewriteQuery`): each part is
 * rewritten as a statement of its own and must stay one query, which replaces the part; `undefined`
 * when no part is changed. The queries see the CTEs the part could.
 */
export const partsRewrite = (
  state: Structure,
  temporaries: Temporaries,
  statement: DataStatement,
): PartsRewrite | undefined => {
  if (state.rules === undefined || state.rules.size === 0) {
    return undefined;
  }
  const holder: WithClause =
    statement._tag === "QueryStatement" ? statement.query : "with" in statement ? statement : {};
  const parts = new Map<number, readonly RewrittenQuery[]>();
  let returning = false;
  for (const [at, cte] of (holder.with ?? []).entries()) {
    if (!isCteWrite(cte.query)) {
      continue;
    }
    const part = qualified(cte.query, temporaries);
    if (part._tag === "Merge") {
      const refused = mergeRefusal(state, part);
      if (refused !== undefined) {
        return refused as PartsRewrite;
      }
      continue;
    }
    const found = ruleRewrite(state, part as RuleWrite);
    if (found === undefined) {
      continue;
    }
    if (found._tag === "Refused") {
      return found;
    }
    const identity = relationIdentity(part.schema, part.name);
    const refuse = (reason: string): PartsRewrite => ({ _tag: "Refused", identity, reason });
    const [only] = found.entries;
    if (found.entries.length === 0) {
      return refuse(
        "DO INSTEAD NOTHING rules are not supported for data-modifying statements in WITH",
      );
    }
    if (found.entries.length > 1) {
      return refuse(partMessage(found.entries.map((entry) => entry.origin)));
    }
    if (isNotification(only!)) {
      return refuse(
        "DO INSTEAD NOTIFY rules are not supported for data-modifying statements in WITH",
      );
    }
    const visible = partCtes(holder, cte, at);
    const shared: WithClause = {
      ...(holder.recursive === true ? { recursive: true as const } : {}),
      with: visible,
    };
    returning ||= part.returning !== undefined;
    parts.set(
      at,
      found.queries.map((query) => ({
        ...query,
        statement: visible.length === 0 ? query.statement : withCtes(query.statement, shared),
      })),
    );
  }
  return parts.size === 0 ? undefined : { _tag: "Rewritten", parts, returning };
};

/**
 * Why PostgreSQL refuses `statement` on relations with rules, or `undefined` (ADR 0061 Decision
 * 11.5): its data-modifying `WITH` parts first, then the statement itself.
 */
export const rulesRefusal = (
  state: Structure,
  temporaries: Temporaries,
  statement: DataStatement,
): Extract<RuleRewrite, { readonly _tag: "Refused" }> | undefined => {
  if (state.rules === undefined || state.rules.size === 0) {
    return undefined;
  }
  const parts = partsRewrite(state, temporaries, statement);
  if (parts?._tag === "Refused") {
    return parts;
  }
  const own = qualified(statement, temporaries);
  const found =
    own._tag === "Merge"
      ? mergeRefusal(state, own)
      : own._tag === "Delete" || own._tag === "Insert" || own._tag === "Update"
        ? ruleRewrite(state, own)
        : undefined;
  return found?._tag === "Refused" ? found : undefined;
};

/** The statement kept under a conditional `INSTEAD` rule: `(condition) IS NOT TRUE` added. */
const keptUnder = (statement: RuleWrite, rows: Rows, where: Expression): RuleWrite => {
  const negated: Expression = {
    _tag: "IsExpression",
    expression: rows.inStatement(where) as Expression,
    negated: true,
    test: "TRUE",
  };
  if (statement._tag !== "Insert") {
    const condition = conjunction(statement.where, negated);
    return { ...statement, ...(condition === undefined ? {} : { where: condition }) };
  }
  // The rows the statement inserts, filtered: `INSERT … SELECT` of the columns it assigns from
  // `NEW`, so the others keep their defaults.
  const listed = rows.listed ?? [];
  const { defaultValues: _defaults, values: _values, ...rest } = statement;
  return {
    ...rest,
    ...(listed.length === 0 || statement.columns !== undefined
      ? {}
      : { columns: listed.map((column) => ({ column })) }),
    query: select(
      listed.map((name) => rows.inStatement(reference("new", name)) as Expression),
      rows.source(true),
      negated,
    ),
  };
};
