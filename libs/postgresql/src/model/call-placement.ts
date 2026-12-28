// Where PostgreSQL refuses an aggregate or a window call (ADR 0057 Decision 2, PGE-06-2): in a
// clause that has no groups or windows, inside another aggregate or window call, and the forms of
// a call that do not fit its function. The messages are PostgreSQL's (parse_agg.c, parse_func.c),
// SQLSTATE 42803, 42P20, 42809 or 42704; the model reports each as `IncompatibleChange`.
import type { DatabaseFunction } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { NamedWindow, WindowDefinition } from "../codecs/query/types.ts";
import { windowError } from "../codecs/query/window.ts";
import {
  builtinAggregateNames,
  builtinFunctionNames,
  builtinFunctions,
  builtinPlainNames,
  builtinWindowNames,
  orderedSetAggregates,
} from "./builtin-catalog.ts";
import { defaultNamespace } from "./identity.ts";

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

/** The nodes of a `GROUP BY` list that group by what they hold, not by themselves. */
const groupStructure: Readonly<Record<string, true>> = {
  Cube: true,
  EmptyGroupingSet: true,
  GroupingList: true,
  GroupingSets: true,
  Rollup: true,
};

/**
 * The first aggregate or window call of `node` that PostgreSQL refuses, in its words, or
 * `undefined`. Subqueries are their own place. Outside a query, the places that refuse them are
 * the expressions of constraints, defaults, generated columns, indexes, partitions, triggers,
 * `USING`, and the `SET`, `WHERE`, `VALUES`, `RETURNING`, `LIMIT` and `OFFSET` of a statement.
 */
export const callPlacementProblem = (
  node: unknown,
  /** The aggregates declared before the statement (`CREATE AGGREGATE`). */
  declared: readonly DatabaseFunction[] = [],
  /** The place `node` is in, when it is not a statement. */
  label?: string,
): string | undefined => {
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

  const call = (value: Record<string, unknown>, place: Place, aggregateNode = false) => {
    const name = value["name"] as string;
    const schema = value["schema"] as string | undefined;
    const catalog = schema === undefined || schema === "pg_catalog";
    const over = value["over"] as WindowDefinition | undefined;
    const named = value["window"] as string | undefined;
    const windowed = over !== undefined || named !== undefined;
    const written = value["arguments"];
    const count = Array.isArray(written) ? written.length : 0;
    const sorted = Array.isArray(value["withinGroup"]) ? value["withinGroup"].length : 0;
    // The declared aggregates a call may reach: the sorted arguments of `WITHIN GROUP` join its own.
    const mine =
      schema === "pg_catalog" || (schema === undefined && builtinFunctionNames().has(name))
        ? []
        : declared.filter(
            (fn) => fn.name === name && fn.identity.schema === (schema ?? defaultNamespace),
          );
    const reaches = (fn: DatabaseFunction, given: number) => {
      const inputs = (fn.definition["arguments"] as readonly Record<string, unknown>[]).filter(
        (argument) => argument["mode"] !== "out",
      );
      return inputs.some((argument) => argument["mode"] === "variadic")
        ? given >= inputs.length - 1
        : given === inputs.length;
    };
    const declaredAggregate = mine.some((fn) => reaches(fn, count + sorted));
    const aggregate =
      aggregateNode || declaredAggregate || (catalog && builtinAggregateNames().has(name));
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
      } else if (
        declaredAggregate &&
        !mine.some(
          (fn) => fn.definition["directArguments"] !== undefined && reaches(fn, count + sorted),
        )
      ) {
        refuse(`${name} is not an ordered-set aggregate, so it cannot have WITHIN GROUP`);
      }
    } else if (
      !windowed &&
      ((ordered && takes(name, count)) ||
        mine.some((fn) => fn.definition["directArguments"] !== undefined && reaches(fn, count)))
    ) {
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
    groupedArguments(value);
  };

  /**
   * The arguments of a `GROUPING` of this query level must be grouping expressions: a column the
   * `GROUP BY` names, or an expression equal to one of its. A column is matched by its name, so a
   * qualifier the engine would resolve differently is not told apart.
   */
  const groupedArguments = (value: Record<string, unknown>) => {
    const grouped: string[] = [];
    const columns = new Set<string>();
    const collect = (item: unknown): void => {
      if (Array.isArray(item)) {
        item.forEach(collect);
      } else if (isRecord(item)) {
        if (item["_tag"] === "ColumnReference") {
          columns.add(item["column"] as string);
        }
        if (Object.hasOwn(groupStructure, item["_tag"] as string)) {
          Object.values(item).forEach(collect);
        } else {
          grouped.push(JSON.stringify(item));
        }
      }
    };
    collect(value["groupBy"]);
    const check = (item: unknown): void => {
      if (Array.isArray(item)) {
        item.forEach(check);
      } else if (isRecord(item) && item["_tag"] !== "Query" && item["_tag"] !== "SelectCore") {
        if (item["_tag"] === "GroupingCall") {
          for (const argument of item["arguments"] as readonly Record<string, unknown>[]) {
            const named = argument["_tag"] === "ColumnReference";
            if (
              named
                ? !columns.has(argument["column"] as string)
                : !grouped.includes(JSON.stringify(argument))
            ) {
              refuse(
                "arguments to GROUPING must be grouping expressions of the associated query level",
              );
            }
          }
        }
        Object.values(item).forEach(check);
      }
    };
    check([value["columns"], value["having"], value["distinctOn"]]);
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
      case "CopyFrom": {
        labelled(value, { where: "COPY FROM WHERE conditions" }, place);
        return;
      }
      case "Query": {
        const body = value["body"];
        const windows =
          isRecord(body) && body["_tag"] === "SelectCore"
            ? ((body["windows"] ?? []) as readonly NamedWindow[])
            : [];
        for (const [key, item] of Object.entries(value)) {
          if (key === "limit" || key === "offset") {
            walk(item, within({ windows }, key.toUpperCase()));
          } else {
            walk(item, key === "body" || key === "with" ? fresh : { windows });
          }
        }
        return;
      }
      case "Check": {
        labelled(value, { expression: "check constraints" }, place);
        return;
      }
      case "Default":
      case "SetDefault": {
        labelled(value, { expression: "DEFAULT expressions" }, place);
        return;
      }
      case "Generated":
      case "SetExpression": {
        labelled(value, { expression: "column generation expressions" }, place);
        return;
      }
      case "CreateIndex": {
        labelled(value, { terms: "index expressions", where: "index predicates" }, place);
        return;
      }
      case "AlterPolicyChange":
      case "CreatePolicy": {
        labelled(value, { check: "policy expressions", using: "policy expressions" }, place);
        return;
      }
      case "CreateStatistics": {
        labelled(value, { terms: "statistics expressions" }, place);
        return;
      }
      case "CreateTrigger": {
        labelled(value, { when: "trigger WHEN conditions" }, place);
        return;
      }
      case "AlterColumnType": {
        labelled(value, { using: "transform expressions" }, place);
        return;
      }
      case "Update": {
        labelled(value, { assignments: "UPDATE", returning: "RETURNING", where: "WHERE" }, place);
        return;
      }
      case "Delete": {
        labelled(value, { returning: "RETURNING", where: "WHERE" }, place);
        return;
      }
      case "Insert": {
        labelled(value, { returning: "RETURNING", values: "VALUES" }, place);
        return;
      }
      case "ValuesBody": {
        walk(value["rows"], within(place, "VALUES"));
        return;
      }
      case "FunctionCall": {
        call(value, place);
        return;
      }
      case "JsonArrayAggCall":
      case "JsonObjectAggCall": {
        // The SQL/JSON aggregates are aggregate calls whose operands are the entry and the sort.
        const entry = value["entry"] as
          | { readonly key: unknown; readonly value: unknown }
          | undefined;
        call(
          {
            ...value,
            arguments: entry === undefined ? [value["value"]] : [entry.key, entry.value],
            name: value["_tag"] === "JsonArrayAggCall" ? "json_arrayagg" : "json_objectagg",
          },
          place,
          true,
        );
        return;
      }
      case "GroupingCall": {
        // `GROUPING` is refused where an aggregate is, in the words of parse_agg.c.
        if (place.aggregate?.startsWith("aggregate functions are not allowed in ")) {
          refuse(place.aggregate.replace("aggregate functions", "grouping operations"));
        } else if (Array.isArray(value["arguments"]) && value["arguments"].length > 31) {
          refuse("GROUPING must have fewer than 32 arguments");
        }
        walk(value["arguments"], place);
        return;
      }
      case "Join": {
        walk(value["left"], place);
        walk(value["right"], place);
        walk(value["on"], within(place, "JOIN conditions"));
        return;
      }
      case "JsonTable":
      case "TableFunction":
      case "XmlTable": {
        const denied = within(place, "functions in FROM");
        Object.values(value).forEach((item) => walk(item, denied));
        return;
      }
      default: {
        labelled(
          value,
          { bound: "partition bound", partitionBy: "partition key expressions" },
          place,
        );
      }
    }
  };

  /** Walks the parts of `value` named in `labels` as that place, and the others as `place`. */
  const labelled = (
    value: Record<string, unknown>,
    labels: Readonly<Record<string, string>>,
    place: Place,
  ) => {
    for (const [key, item] of Object.entries(value)) {
      const label = labels[key];
      walk(item, label === undefined ? place : within(place, label));
    }
  };

  walk(node, label === undefined ? fresh : within(fresh, label));
  return first;
};
