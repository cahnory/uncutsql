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
import { qualified, resolveDataStatement } from "./data-resolution.ts";
import type { DataFacts, DataStatement } from "./data-resolution.ts";
import { conjunction } from "./derived-tables.ts";
import { relationIdentity } from "./identity.ts";
import { mapChildren, tableBodyCore } from "./query-nodes.ts";
import { firingRules, ruleDefinitionOf } from "./rules.ts";
import type { Temporaries } from "./temporary-tables.ts";
import { writtenViewColumns } from "./view-writes.ts";
import { viewDefaults } from "./views.ts";

/** A statement a rule rewrites. */
export type RuleWrite = Delete | Insert | Update;

/** A query of a rewrite. */
export type RewrittenStatement = QueryStatement | RuleWrite;

export interface RewrittenQuery {
  /** Set when the query could not be built exactly: its rows and values are opaque. */
  readonly opaque?: true;
  readonly statement: RewrittenStatement;
}

export type RuleRewrite =
  /** The queries PostgreSQL runs, in its order. */
  | { readonly _tag: "Rewritten"; readonly queries: readonly RewrittenQuery[] }
  /** PostgreSQL refuses the statement (42P17), in its words. */
  | { readonly _tag: "Refused"; readonly identity: TableIdentity; readonly reason: string }
  /** What PGO-09-5 refuses as PostgreSQL does: a `RETURNING`, `ON CONFLICT` or `WITH` part. */
  | { readonly _tag: "Waits"; readonly identity: TableIdentity; readonly reason: string };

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

/**
 * What a statement its rules rewrite reads and writes (ADR 0061 Decision 11.4): what every query of
 * the rewrite reads and writes; the writes other than the statement's own are its parts, as those
 * of a data-modifying `WITH` are. `facts` are the statement's own, returned when no rule fires.
 */
export const rewrittenFacts = (
  state: Structure,
  temporaries: Temporaries,
  statement: DataStatement,
  facts: DataFacts,
): DataFacts => {
  if (
    (statement._tag !== "Delete" && statement._tag !== "Insert" && statement._tag !== "Update") ||
    facts.parts !== undefined
  ) {
    return facts;
  }
  const rewrite = ruleRewrite(state, qualified(statement, temporaries));
  if (rewrite?._tag !== "Rewritten") {
    return facts;
  }
  const own = (query: RewrittenStatement) =>
    query._tag === statement._tag &&
    facts.target !== undefined &&
    tableKey(relationIdentity(query.schema, query.name)) === tableKey(facts.target);
  const resolved = rewrite.queries.map(({ statement: query }) => ({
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
  return {
    ...facts,
    reads: union(resolved.map(({ facts: found }) => found.reads)),
    writes: union([facts.writes, ...resolved.map(({ facts: found }) => found.writes)]),
    ...(parts.length === 0 ? {} : { parts }),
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

/** Why a statement on a relation with rules waits for PGO-09-5, or `undefined`. */
const waits = (statement: RuleWrite): string | undefined => {
  if (statement.returning !== undefined) {
    return "RETURNING";
  }
  if (statement._tag === "Insert" && statement.onConflict !== undefined) {
    return "ON CONFLICT";
  }
  return statement.with?.some((part) => isCteWrite(part.query)) === true
    ? "a data-modifying WITH"
    : undefined;
};

const label = ({ name, schema }: TableIdentity) => `${schema}.${name}`;

/**
 * The queries PostgreSQL runs for `statement`, its table names qualified; `undefined` when no rule
 * fires on the relation it writes.
 */
export const ruleRewrite = (state: Structure, statement: RuleWrite): RuleRewrite | undefined => {
  type Stopped = Exclude<RuleRewrite, { readonly _tag: "Rewritten" }>;
  const rewrite = (
    query: RuleWrite,
    events: readonly string[],
    inexact: boolean,
  ): readonly RewrittenQuery[] | Stopped => {
    const identity = relationIdentity(query.schema, query.name);
    const event = query._tag.toLowerCase() as Event;
    const fired = firingRules(state.rules, identity, event);
    const own: RewrittenQuery = { statement: query, ...(inexact ? { opaque: true as const } : {}) };
    if (fired.length === 0) {
      return [own];
    }
    const part = waits(query);
    if (part !== undefined) {
      return {
        _tag: "Waits",
        identity,
        reason: `rule ${fired[0]!.name} on ${label(identity)} applies to it, and the rule rewrite of ${part} is not modelled yet`,
      };
    }
    const key = `${tableKey(identity)}\u0000${event}`;
    if (events.includes(key)) {
      return {
        _tag: "Refused",
        identity,
        reason: `infinite recursion detected in rules for relation ${JSON.stringify(identity.name)}`,
      };
    }
    const target = targetOf(state, identity);
    if (target === undefined) {
      // A view whose columns are not known: nothing is built exactly.
      return [{ opaque: true, statement: query }];
    }
    const rows = query._tag === "Insert" ? insertRows(query, target) : changeRows(query, target);
    const products: RewrittenQuery[] = [];
    let kept: RuleWrite | undefined = query;
    let keptInexact = inexact;
    for (const rule of fired) {
      const { actions, instead, where } = ruleDefinitionOf(rule);
      for (const action of actions) {
        if (!isRecord(action) || action["_tag"] === "Notify") {
          continue;
        }
        const { returning: _returning, ...written } = action as unknown as RuleWrite;
        const reads = readsRows([written, where], ["old", "new"]);
        const condition = where === undefined ? undefined : (rows.inAction(where) as Expression);
        const built = injected(
          rows.inAction(written) as RewrittenStatement,
          rows.source(reads),
          conjunction(rows.where, condition),
        );
        // The action takes the statement's CTEs (`rewriteRuleAction`).
        const statement =
          query.with === undefined ? built.statement : withCtes(built.statement, query);
        const opaque =
          inexact ||
          !built.exact ||
          rows.inexact(
            (["old", "new"] as const).filter((row) => readsRows([written, where], [row])),
          );
        products.push({ statement, ...(opaque ? { opaque: true as const } : {}) });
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
    const rewritten: RewrittenQuery[] = [];
    for (const product of products) {
      if (product.statement._tag === "QueryStatement") {
        rewritten.push(product);
        continue;
      }
      const found = rewrite(product.statement, [...events, key], product.opaque === true);
      if ("_tag" in found) {
        return found;
      }
      rewritten.push(...found);
    }
    if (kept === undefined) {
      return rewritten;
    }
    const original: RewrittenQuery = {
      statement: kept,
      ...(keptInexact ? { opaque: true as const } : {}),
    };
    return query._tag === "Insert" ? [original, ...rewritten] : [...rewritten, original];
  };
  const identity = relationIdentity(statement.schema, statement.name);
  if (firingRules(state.rules, identity, statement._tag.toLowerCase()).length === 0) {
    return undefined;
  }
  const found = rewrite(statement, [], false);
  return "_tag" in found ? found : { _tag: "Rewritten", queries: found };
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
