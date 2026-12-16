// The locking clause, and what PostgreSQL refuses of a query's tail, in its words (ADR 0054
// Decision 3).
import { Effect } from "effect";

import { encodeError, located, make } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { isRecord } from "@uncutsql/core/utils";

import { builtinAggregateNames } from "../../model/builtin-functions.ts";
import {
  comma,
  decodeQualifiedName,
  finish,
  nonEmpty,
  phrase,
  reader,
  take,
} from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import { functionItemName } from "./from.ts";
import type { FromItem, LockingClause, Query, QueryOperand } from "./types.ts";

const words = {
  for: keyword("FOR"),
  of: keyword("OF"),
};

const strengths: readonly (readonly [Codec<void>, LockingClause["strength"]])[] = [
  [phrase("NO KEY UPDATE"), "NO KEY UPDATE"],
  [phrase("KEY SHARE"), "KEY SHARE"],
  [keyword("UPDATE"), "UPDATE"],
  [keyword("SHARE"), "SHARE"],
];

const waits: readonly (readonly [Codec<void>, NonNullable<LockingClause["wait"]>])[] = [
  [keyword("NOWAIT"), "NOWAIT"],
  [phrase("SKIP LOCKED"), "SKIP LOCKED"],
];

/** `FOR strength [OF name [, …]] [NOWAIT | SKIP LOCKED]`. */
export const lockingClauseRule = (names: PostgresNames): Codec<LockingClause> =>
  located(
    "LockingClause",
    make<LockingClause>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.for)) === undefined) {
            return yield* rejectAt(cursor, "FOR");
          }
          let strength: LockingClause["strength"] | undefined;
          for (const [codec, value] of strengths) {
            if ((yield* take(state, codec)) !== undefined) {
              strength = value;
              break;
            }
          }
          if (strength === undefined) {
            return yield* rejectAt(state.cursor, "UPDATE, NO KEY UPDATE, SHARE or KEY SHARE");
          }
          let of: string[] | undefined;
          if ((yield* take(state, words.of)) !== undefined) {
            of = [];
            do {
              const at = state.cursor;
              const found = yield* decodeQualifiedName(names, state);
              if (found.schema !== undefined) {
                return yield* rejectAt(
                  at,
                  `a relation name (FOR ${strength} must specify unqualified relation names)`,
                );
              }
              of.push(found.name);
            } while ((yield* take(state, comma)) !== undefined);
          }
          let wait: LockingClause["wait"];
          for (const [codec, value] of waits) {
            if ((yield* take(state, codec)) !== undefined) {
              wait = value;
              break;
            }
          }
          return finish(state, {
            ...(of === undefined ? {} : { of }),
            strength,
            ...(wait === undefined ? {} : { wait }),
          });
        }),
      encode: ({ of, strength, wait }) =>
        Effect.gen(function* () {
          if (!strengths.some(([, value]) => value === strength)) {
            return yield* encodeError(`Unknown lock strength ${String(strength)}`);
          }
          const parts = [`FOR ${strength}`];
          if (of !== undefined) {
            const printed: string[] = [];
            for (const name of yield* nonEmpty(of, "locked relation")) {
              printed.push(yield* names.columnId.encode(name));
            }
            parts.push(`OF ${printed.join(", ")}`);
          }
          if (wait !== undefined) {
            if (!waits.some(([, value]) => value === wait)) {
              return yield* encodeError(`Unknown lock wait policy ${String(wait)}`);
            }
            parts.push(wait);
          }
          return parts.join(" ");
        }),
    }),
  );

const isWindowed = (call: Record<string, unknown>): boolean =>
  call["over"] !== undefined || call["window"] !== undefined;

/** Whether `node` calls a built-in aggregate (or, with `windowed`, a window call) at this level. */
const aggregates = (node: unknown, windowed = false): boolean => {
  if (Array.isArray(node)) {
    return node.some((item) => aggregates(item, windowed));
  }
  if (!isRecord(node) || node["_tag"] === "Query") {
    return false;
  }
  return (
    (node["_tag"] === "FunctionCall" &&
      (windowed
        ? isWindowed(node)
        : !isWindowed(node) &&
          (node["schema"] === undefined || node["schema"] === "pg_catalog") &&
          builtinAggregateNames().has(node["name"] as string))) ||
    Object.values(node).some((item) => aggregates(item, windowed))
  );
};

interface Locked {
  readonly cte: boolean;
  /** A function or a table function (`JSON_TABLE`), which cannot be locked. */
  readonly function?: "function" | "table function";
  /** The alias of a joined table or of its `USING`, which cannot be locked. */
  readonly join?: true;
  /** Absent where `OF` cannot name the item. */
  readonly name?: string | undefined;
  /** On the nullable side of an outer join. */
  readonly nullable: boolean;
}

const lockable = (
  item: FromItem,
  ctes: ReadonlySet<string>,
  nullable: boolean,
): readonly Locked[] => {
  switch (item._tag) {
    case "FromList":
      return item.items.flatMap((entry) => lockable(entry, ctes, nullable));
    case "Join": {
      const { alias, kind, left, right, usingAlias } = item;
      // `OF` names the tables inside an aliased join too, as PostgreSQL reads its range table.
      return [
        ...lockable(left, ctes, nullable || kind === "RIGHT" || kind === "FULL"),
        ...lockable(right, ctes, nullable || kind === "LEFT" || kind === "FULL"),
        ...[usingAlias, alias].flatMap((name) =>
          name === undefined ? [] : [{ cte: false, join: true as const, name, nullable }],
        ),
      ];
    }
    case "DerivedTable":
      return [{ cte: false, name: item.alias, nullable }];
    case "TableFunction":
      return [{ cte: false, function: "function", name: functionItemName(item), nullable }];
    case "JsonTable":
    case "XmlTable":
      return [{ cte: false, function: "table function", name: functionItemName(item), nullable }];
    case "TableReference": {
      const { alias, schema, table } = item;
      return [{ cte: schema === undefined && ctes.has(table), name: alias ?? table, nullable }];
    }
  }
};

/** Whether a parenthesized operand of the set operation `body` locks rows. */
const lockingOperand = (body: QueryOperand): LockingClause | undefined => {
  if (body._tag === "Query") {
    return body.locking?.[0] ?? lockingOperand(body.body);
  }
  return body._tag === "CompoundSelect"
    ? (lockingOperand(body.left) ?? lockingOperand(body.right))
    : undefined;
};

const lockingError = (query: Query): string | undefined => {
  const { body, locking } = query;
  const set = body._tag === "CompoundSelect";
  const first = locking?.[0] ?? (set ? lockingOperand(body) : undefined);
  if (first === undefined) {
    return undefined;
  }
  const clause = `FOR ${first.strength}`;
  if (set) {
    return `${clause} is not allowed with UNION/INTERSECT/EXCEPT`;
  }
  if (body._tag === "ValuesBody") {
    return `${clause} cannot be applied to VALUES`;
  }
  if (body._tag === "SelectCore") {
    if (body.distinct) {
      return `${clause} is not allowed with DISTINCT clause`;
    }
    if (body.groupBy !== undefined) {
      return `${clause} is not allowed with GROUP BY clause`;
    }
    if (body.having !== undefined) {
      return `${clause} is not allowed with HAVING clause`;
    }
    if (aggregates([body.columns, query.orderBy])) {
      return `${clause} is not allowed with aggregate functions`;
    }
    if (aggregates([body.columns, query.orderBy], true)) {
      return `${clause} is not allowed with window functions`;
    }
  }
  const from = body._tag === "TableBody" ? body.relation : (body as { from?: FromItem }).from;
  const ctes = new Set((query.with ?? []).map((cte) => cte.name));
  const items = from === undefined ? [] : lockable(from, ctes, false);
  for (const { of, strength } of locking!) {
    // Without `OF`, a CTE reference is not locked; naming one is refused.
    const targets = items.filter((item) =>
      of === undefined
        ? !item.cte && item.join === undefined && item.function === undefined
        : item.name !== undefined && of.includes(item.name),
    );
    const function_ = targets.find((item) => item.function !== undefined)?.function;
    if (function_ !== undefined) {
      return `FOR ${strength} cannot be applied to a ${function_}`;
    }
    if (targets.some((item) => item.cte)) {
      return `FOR ${strength} cannot be applied to a WITH query`;
    }
    if (targets.some((item) => item.join)) {
      return `FOR ${strength} cannot be applied to a join`;
    }
    if (targets.some((item) => item.nullable)) {
      return `FOR ${strength} cannot be applied to the nullable side of an outer join`;
    }
  }
  return undefined;
};

/** Why PostgreSQL refuses the locking clauses or `WITH TIES` of `query`, in its words. */
export const tailError = (query: Query): string | undefined => {
  if (query.withTies === true) {
    if (query.orderBy === undefined) {
      return "WITH TIES cannot be specified without ORDER BY clause";
    }
    if (query.locking?.some((clause) => clause.wait === "SKIP LOCKED")) {
      return "SKIP LOCKED and WITH TIES options cannot be used together";
    }
  }
  return lockingError(query);
};
