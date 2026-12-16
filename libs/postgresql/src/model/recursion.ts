// The refusals PostgreSQL raises on `WITH RECURSIVE`, `SEARCH` and `CYCLE`, in its words.
import { isRecord } from "@uncutsql/core/utils";

import { subqueryTags } from "../codecs/expression/types.ts";
import type { CommonTableExpression, Query, WithClause } from "../codecs/query/types.ts";
import { builtinAggregateNames } from "./builtin-functions.ts";
import { cteDependencies, cteReferences, selfReferencing } from "./query-nodes.ts";

type Record_ = Readonly<Record<string, unknown>>;

/** Whether two CTEs of the list read each other, directly or not. */
const mutual = (clause: WithClause): boolean => {
  const items = clause.with ?? [];
  const reaches = (from: CommonTableExpression, to: string, seen: Set<string>): boolean =>
    cteDependencies(clause, from).some((name) => {
      if (name === to) {
        return true;
      }
      if (seen.has(name)) {
        return false;
      }
      seen.add(name);
      return reaches(
        items.find((item) => item.name === name)!,
        to,
        seen,
      );
    });
  return items.some((cte) => reaches(cte, cte.name, new Set()));
};

/** Why the recursive term of `name` may not read itself where it does. */
const misplaced = (name: string, term: unknown): string | undefined => {
  let count = 0;
  const reference = (where: string) =>
    `recursive reference to query "${name}" must not appear ${where}`;
  const walk = (node: unknown, within: string | undefined): string | undefined => {
    if (Array.isArray(node)) {
      return first(node.map((item) => [item, within] as const));
    }
    if (!isRecord(node)) {
      return undefined;
    }
    const tag = node["_tag"] as string;
    if (tag === "TableReference") {
      if (node["schema"] !== undefined || node["table"] !== name) {
        return undefined;
      }
      count += 1;
      return within !== undefined
        ? reference(within)
        : count > 1
          ? reference("more than once")
          : undefined;
    }
    // A `WITH` inside the term is read as a subquery; one that declares the name again hides it.
    const ctes = node["with"] as readonly CommonTableExpression[] | undefined;
    if (ctes !== undefined) {
      return cteReferences(node, new Set([name])).length
        ? reference("within a subquery")
        : undefined;
    }
    if (subqueryTags.has(tag)) {
      return first(Object.values(node).map((item) => [item, "within a subquery"] as const));
    }
    if (tag === "Join") {
      const outer = (side: string) =>
        node["kind"] === "FULL" || node["kind"] === side ? "within an outer join" : within;
      return first([
        [node["left"], outer("RIGHT")],
        [node["right"], outer("LEFT")],
        [node["on"], within],
      ]);
    }
    if (tag === "CompoundSelect" && node["operator"] !== "UNION") {
      const other = `within ${node["operator"] as string}`;
      const both = node["all"] === true ? other : within;
      return first([
        [node["left"], both],
        [node["right"], node["operator"] === "EXCEPT" ? other : both],
      ]);
    }
    return first(Object.values(node).map((item) => [item, within] as const));
  };
  const first = (parts: readonly (readonly [unknown, string | undefined])[]) => {
    for (const [node, within] of parts) {
      const found = walk(node, within);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };
  return walk(term, undefined);
};

/** Whether `node` calls an aggregate of its own query level. */
const aggregates = (node: unknown): boolean => {
  if (Array.isArray(node)) {
    return node.some(aggregates);
  }
  if (!isRecord(node) || subqueryTags.has(node["_tag"] as string)) {
    return false;
  }
  return (
    (node["_tag"] === "FunctionCall" &&
      node["over"] === undefined &&
      builtinAggregateNames().has(node["name"] as string)) ||
    Object.values(node).some(aggregates)
  );
};

const formError = (name: string, query: Record_): string | undefined => {
  const body = query["body"] as Record_;
  if (body["_tag"] !== "CompoundSelect" || body["operator"] !== "UNION") {
    return `recursive query "${name}" does not have the form non-recursive-term UNION [ALL] recursive-term`;
  }
  for (const [key, clause] of [
    ["orderBy", "ORDER BY"],
    ["offset", "OFFSET"],
    ["limit", "LIMIT"],
    ["locking", "FOR UPDATE/SHARE"],
  ] as const) {
    if (query[key] !== undefined) {
      return `${clause} in a recursive query is not implemented`;
    }
  }
  const self = new Set([name]);
  if (cteReferences([query["with"] ?? [], body["left"]], self).length) {
    return `recursive reference to query "${name}" must not appear within its non-recursive term`;
  }
  const term = body["right"] as Record_;
  return (
    misplaced(name, term) ??
    (term["_tag"] === "SelectCore" && aggregates([term["columns"], term["having"]])
      ? "aggregate functions are not allowed in a recursive query's recursive term"
      : undefined)
  );
};

/** Why `SEARCH` or `CYCLE` of a recursive CTE is refused; `names` are its columns when known. */
const clauseError = (
  { cycle, query, search }: CommonTableExpression,
  names: readonly string[] | undefined,
): string | undefined => {
  const body = (query as Query).body as unknown as Record_;
  for (const [side, term] of [
    ["left", body["left"] as Record_],
    ["right", body["right"] as Record_],
  ] as const) {
    if (term["_tag"] === "CompoundSelect" || term["_tag"] === "Query") {
      return `with a SEARCH or CYCLE clause, the ${side} side of the UNION must be a SELECT`;
    }
  }
  const listed = (kind: string, columns: readonly string[]) => {
    for (const [at, column] of columns.entries()) {
      if (names !== undefined && !names.includes(column)) {
        return `${kind} column "${column}" not in WITH query column list`;
      }
      if (columns.indexOf(column) !== at) {
        return `${kind} column "${column}" specified more than once`;
      }
    }
    return undefined;
  };
  const added = (kind: string, column: string) =>
    names?.includes(column) === true
      ? `${kind} column name "${column}" already used in WITH query column list`
      : undefined;
  const own =
    (search && (listed("search", search.by) ?? added("search sequence", search.set))) ??
    (cycle &&
      (listed("cycle", cycle.columns) ??
        added("cycle mark", cycle.set) ??
        added("cycle path", cycle.using) ??
        (cycle.set === cycle.using
          ? "cycle mark column name and cycle path column name are the same"
          : undefined)));
  if (own !== undefined || search === undefined || cycle === undefined) {
    return own;
  }
  return search.set === cycle.set
    ? "search sequence column name and cycle mark column name are the same"
    : search.set === cycle.using
      ? "search sequence column name and cycle path column name are the same"
      : undefined;
};

/**
 * Why PostgreSQL refuses the `WITH` of a statement: the first problem, or `undefined`. `namesOf`
 * gives the columns of a CTE, without those `SEARCH` and `CYCLE` add, when they are all known.
 */
export const recursionProblem = (
  clause: WithClause,
  namesOf: (cte: CommonTableExpression) => readonly string[] | undefined,
): { readonly name: string; readonly reason: string } | undefined => {
  const items = clause.with ?? [];
  if (clause.recursive === true && mutual(clause)) {
    return {
      name: items[0]!.name,
      reason: "mutual recursion between WITH items is not implemented",
    };
  }
  for (const cte of items) {
    const { cycle, name, query, search } = cte;
    const clauses = search !== undefined || cycle !== undefined;
    const reason = selfReferencing(clause, cte)
      ? (formError(name, query as unknown as Record_) ??
        (clauses ? clauseError(cte, namesOf(cte)) : undefined))
      : clauses
        ? "WITH query is not recursive"
        : undefined;
    if (reason !== undefined) {
      return { name, reason };
    }
  }
  return undefined;
};
