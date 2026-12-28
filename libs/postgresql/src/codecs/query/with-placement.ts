// Where a data-modifying `WITH` may stand, and how its CTEs may be read (ADR 0054 Decision 4.2),
// refused with PostgreSQL's messages once a whole statement is read.
import { Effect } from "effect";

import type { Codec } from "@uncutsql/codec";
import { isRecord } from "@uncutsql/core/utils";

import { cteReferences } from "../../model/query-nodes.ts";
import { rejectAt } from "../expression/members.ts";
import { isCteWrite } from "./types.ts";
import type { CommonTableExpression, WithClause } from "./types.ts";

const isWriteCte = (node: unknown): node is CommonTableExpression =>
  isRecord(node) &&
  node["_tag"] === "CommonTableExpression" &&
  isCteWrite((node as unknown as CommonTableExpression).query);

/** Whether a CTE that modifies data stands anywhere inside `node`. */
const holdsWriteCte = (node: unknown): boolean =>
  Array.isArray(node)
    ? node.some(holdsWriteCte)
    : isRecord(node) && (isWriteCte(node) || Object.values(node).some(holdsWriteCte));

const without = (node: object, key: string) =>
  Object.fromEntries(Object.entries(node).filter(([name]) => name !== key));

/** The core `INTO` of a top-level query reads: the first of its body, through a compound's left. */
const intoCore = (query: unknown): unknown => {
  let node = isRecord(query) && query["_tag"] === "Query" ? query["body"] : query;
  while (isRecord(node)) {
    if (node["_tag"] === "CompoundSelect") {
      node = node["left"];
    } else if (node["_tag"] === "Query") {
      node = node["body"];
    } else {
      return node;
    }
  }
  return undefined;
};

/** The `SELECT … INTO` cores inside `node`, and whether each stands right of a set operator. */
const intoCores = (node: unknown, right: boolean, found: [unknown, boolean][] = []) => {
  if (Array.isArray(node)) {
    node.forEach((item) => intoCores(item, right, found));
  } else if (isRecord(node)) {
    if (node["_tag"] === "SelectCore" && node["into"] !== undefined) {
      found.push([node, right]);
    }
    const compound = node["_tag"] === "CompoundSelect";
    for (const [key, value] of Object.entries(node)) {
      intoCores(value, right || (compound && key === "right"), found);
    }
  }
  return found;
};

/**
 * Why PostgreSQL refuses a `SELECT … INTO` of `statement`, or `undefined`: only the first core of
 * the query of a top-level `QueryStatement` may have one.
 */
const intoProblem = (statement: unknown): string | undefined => {
  const top = isRecord(statement) ? statement["_tag"] : undefined;
  const first =
    top === "QueryStatement"
      ? intoCore((statement as Record<string, unknown>)["query"])
      : undefined;
  for (const [core, right] of intoCores(statement, false)) {
    if (core !== first) {
      return top === "CreateTableAs"
        ? "CREATE TABLE AS cannot specify INTO"
        : right && top === "QueryStatement"
          ? "INTO is only allowed on first SELECT of UNION/INTERSECT/EXCEPT"
          : "SELECT ... INTO is not allowed here";
    }
  }
  return undefined;
};

/**
 * Why PostgreSQL refuses the data-modifying CTEs of `statement`, or `undefined`. Only the `WITH`
 * of the statement itself, or of the query of a view or `QueryStatement`, may hold them.
 */
const placementProblem = (statement: unknown): string | undefined => {
  if (!isRecord(statement)) {
    return undefined;
  }
  const into = intoProblem(statement);
  if (into !== undefined) {
    return into;
  }
  const view = statement["_tag"] === "CreateView";
  const top = (
    view ||
    statement["_tag"] === "QueryStatement" ||
    statement["_tag"] === "CreateTableAs" ||
    statement["_tag"] === "DeclareCursor"
      ? statement["query"]
      : statement
  ) as WithClause & Record<string, unknown>;
  if (!isRecord(top)) {
    return undefined;
  }
  const items = top.with ?? [];
  if (view && items.some(isWriteCte)) {
    return statement["materialized"] === true
      ? "materialized views must not use data-modifying statements in WITH"
      : "views must not contain data-modifying statements in WITH";
  }
  if (statement["_tag"] === "DeclareCursor" && items.some(isWriteCte)) {
    return "DECLARE CURSOR must not contain data-modifying statements in WITH";
  }
  if (holdsWriteCte([items.map((item) => item.query), without(top, "with")])) {
    return "WITH clause containing a data-modifying statement must be at the top level";
  }
  const rest = without(top, "with");
  for (const [at, cte] of items.entries()) {
    if (!isCteWrite(cte.query)) {
      continue;
    }
    if (top.recursive === true && cteReferences(cte.query, new Set([cte.name])).length > 0) {
      return `recursive query "${cte.name}" must not contain data-modifying statements`;
    }
    const others =
      top.recursive === true ? items.filter((item) => item !== cte) : items.slice(at + 1);
    if (
      cte.query.returning === undefined &&
      cteReferences([others, rest], new Set([cte.name])).length > 0
    ) {
      return `WITH query "${cte.name}" does not have a RETURNING clause`;
    }
  }
  return undefined;
};

/** `codec` that refuses what `placementProblem` finds, at the start of the statement. */
export const placed = <A>(codec: Codec<A>): Codec<A> => ({
  ...codec,
  decode: (cursor) =>
    Effect.flatMap(codec.decode(cursor), (read) => {
      const problem = placementProblem(read.value);
      return problem === undefined ? Effect.succeed(read) : rejectAt(cursor, problem);
    }),
});
