// Where PostgreSQL refuses an aggregate or a window call (ADR 0057 Decision 2, PGE-06-2): in a
// clause that has no groups or windows, inside another aggregate or window call, and the forms of
// a call that do not fit its function. The messages are PostgreSQL's (parse_agg.c, parse_func.c),
// SQLSTATE 42803, 42P20, 42809 or 42704; the model reports each as `IncompatibleChange`.
import { isRecord } from "@uncutsql/core/utils";

import type { NamedWindow, WindowDefinition } from "../codecs/query/types.ts";
import { windowError } from "../codecs/query/window.ts";
import {
  builtinAggregateNames,
  builtinFunctions,
  builtinPlainNames,
  builtinWindowNames,
  orderedSetAggregates,
} from "./builtin-catalog.ts";

/** What the node being walked may hold: the refusals of its place, and the windows in scope. */
interface Place {
  /** The message of an aggregate call here, when there is one. */
  readonly aggregate?: string;
  /** The message of a window call here, when there is one. */
  readonly window?: string;
  readonly windows: readonly NamedWindow[];
}

const fresh: Place = { windows: [] };

const within = (place: Place, label: string): Place => ({
  ...place,
  aggregate: `aggregate functions are not allowed in ${label}`,
  window: `window functions are not allowed in ${label}`,
});

const inlineName = "\u0000inline";

/**
 * The first aggregate or window call of `node` that PostgreSQL refuses, in its words, or
 * `undefined`. Subqueries are their own place; a statement that is not a query has none refused
 * by where it stands.
 */
export const callPlacementProblem = (node: unknown): string | undefined => {
  let first: string | undefined;
  const refuse = (message: string) => {
    first ??= message;
  };

  const definition = (value: WindowDefinition, place: Place) => {
    const windowPlace: Place = {
      ...place,
      window: "window functions are not allowed in window definitions",
    };
    walk([value.partitionBy, value.orderBy], windowPlace);
    const { frame } = value;
    if (frame !== undefined) {
      for (const bound of [frame.start, frame.end]) {
        walk(bound?.offset, {
          ...windowPlace,
          aggregate: `aggregate functions are not allowed in window ${frame.mode}`,
        });
      }
    }
  };

  const call = (value: Record<string, unknown>, place: Place) => {
    const name = value["name"] as string;
    const schema = value["schema"] as string | undefined;
    const catalog = schema === undefined || schema === "pg_catalog";
    const over = value["over"] as WindowDefinition | undefined;
    const named = value["window"] as string | undefined;
    const windowed = over !== undefined || named !== undefined;
    const aggregate = catalog && builtinAggregateNames().has(name);
    const window = catalog && builtinWindowNames().has(name);
    const plain = catalog && builtinPlainNames().has(name);
    const ordered = catalog && orderedSetAggregates.has(name);
    const takes = (function_: string, arguments_: number) =>
      builtinFunctions().some(
        (fn) =>
          fn.name === function_ &&
          fn.kind === "aggregate" &&
          (fn.argumentTypes.length === arguments_ ||
            (fn.variadic !== undefined && arguments_ >= fn.argumentTypes.length)),
      );
    const written = value["arguments"];
    const count = Array.isArray(written) ? written.length : 0;
    const withinGroup = value["withinGroup"] !== undefined;
    // `rank()` is the window function; `rank(1)` is the hypothetical-set aggregate.
    const windowOnly = window && (!aggregate || (ordered && count === 0)) && !plain;
    if (withinGroup) {
      // PostgreSQL adds the sorted arguments to the call's own: a function that cannot take them
      // is not found, which the typing of the call tells.
      if (value["orderBy"] !== undefined) {
        refuse("cannot use multiple ORDER BY clauses with WITHIN GROUP");
      } else if (value["distinct"] === true) {
        refuse("cannot use DISTINCT with WITHIN GROUP");
      } else if (windowed) {
        refuse(`OVER is not supported for ordered-set aggregate ${name}`);
      }
    } else if (ordered && !windowed && takes(name, count)) {
      refuse(`WITHIN GROUP is required for ordered-set aggregate ${name}`);
    }
    if (value["filter"] !== undefined && catalog && !aggregate) {
      refuse(`FILTER specified, but ${name} is not an aggregate function`);
    }
    if (windowed && catalog && plain && !aggregate && !window) {
      refuse(`OVER specified, but ${name} is not a window function nor an aggregate function`);
    }
    if (!windowed && windowOnly) {
      refuse(`window function ${name} requires an OVER clause`);
    }
    if (windowed) {
      if (place.window !== undefined) {
        refuse(place.window);
      }
      if (named !== undefined && !place.windows.some((item) => item.name === named)) {
        refuse(`window "${named}" does not exist`);
      }
      if (over !== undefined) {
        const error = windowError([...place.windows, { definition: over, name: inlineName }]);
        if (error !== undefined) {
          refuse(error);
        }
      }
      if (value["distinct"] === true) {
        refuse("DISTINCT is not implemented for window functions");
      }
      if (value["orderBy"] !== undefined) {
        refuse("aggregate ORDER BY is not implemented for window functions");
      }
    } else if (aggregate && place.aggregate !== undefined) {
      refuse(place.aggregate);
    }
    // The arguments of a window call may hold aggregates, but not windows; those of an aggregate
    // hold neither.
    const inner: Place = windowed
      ? { ...place, window: "window function calls cannot be nested" }
      : aggregate
        ? {
            ...place,
            aggregate: "aggregate function calls cannot be nested",
            window: "aggregate function calls cannot contain window function calls",
          }
        : place;
    walk([written, value["orderBy"], value["withinGroup"]], inner);
    walk(value["filter"], within(inner, "FILTER"));
    if (over !== undefined) {
      definition(over, place);
    }
  };

  const select = (value: Record<string, unknown>) => {
    const windows = (value["windows"] ?? []) as readonly NamedWindow[];
    const place: Place = { windows };
    walk(value["from"], place);
    walk(value["columns"], place);
    walk(value["where"], within(place, "WHERE"));
    walk(value["groupBy"], within(place, "GROUP BY"));
    walk(value["having"], { ...place, window: "window functions are not allowed in HAVING" });
    walk(value["distinctOn"], place);
    for (const item of windows) {
      definition(item.definition, place);
    }
  };

  const walk = (value: unknown, place: Place): void => {
    if (first !== undefined) {
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, place));
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    switch (value["_tag"]) {
      case "SelectCore": {
        select(value);
        return;
      }
      case "Query": {
        const body = value["body"];
        const windows =
          isRecord(body) && body["_tag"] === "SelectCore"
            ? ((body["windows"] ?? []) as readonly NamedWindow[])
            : [];
        for (const [key, item] of Object.entries(value)) {
          walk(item, key === "body" || key === "with" ? fresh : { windows });
        }
        return;
      }
      case "FunctionCall": {
        call(value, place);
        return;
      }
      case "Join": {
        walk(value["left"], place);
        walk(value["right"], place);
        walk(value["on"], within(place, "JOIN conditions"));
        return;
      }
      case "TableFunction": {
        const denied = within(place, "functions in FROM");
        Object.values(value).forEach((item) => walk(item, denied));
        return;
      }
      default: {
        Object.values(value).forEach((item) => walk(item, place));
      }
    }
  };

  walk(node, fresh);
  return first;
};
