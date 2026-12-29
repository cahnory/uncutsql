// What core concludes about the values MySQL's data flows assign, and what the fit guard hook
// answers. Shared by `fit-guard.test.ts` and `native/fit-differential.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { domainOf, fitsInto } from "@uncutsql/core";
import type { DataFlow, FitGuardAnswer } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

/** The data flow of the last statement of `sql`. */
export const lastFlow = (sql: string): DataFlow =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast))).at(
    -1,
  ) as DataFlow;

const assigned = (flow: DataFlow, column: string) => {
  const { domains } = flow;
  assert.ok(domains);
  const { value } = flow.assignments.find((item) => item.column === column)!;
  const { accepts } = domains.targets.find((item) => item.column === column)!;
  const source = domainOf(
    value,
    (read) => domains.reads.find((item) => item.column.column === read.column)?.holds,
  );
  return { accepts, domains, outcome: fitsInto(source, accepts), source, value };
};

/** The fit verdict of one assigned column of a statement. */
export const verdict = (flow: DataFlow, column: string) => assigned(flow, column).outcome._tag;

/** The dialect's answer where core asks for one (ADR 0049 encoding E2), else `undefined`. */
export const guardAnswer = (flow: DataFlow, column: string): FitGuardAnswer | undefined => {
  const { accepts, domains, outcome, source, value } = assigned(flow, column);
  if (outcome._tag !== "MayNotFit" || (value._tag === "Convert" && value.kind === "explicit")) {
    return undefined;
  }
  return dialect.fitGuard!({
    column,
    model: domains.table!,
    reason: outcome.reason,
    rows: flow.rows,
    select: "all",
    source,
    table: flow.target!,
    target: accepts,
    write: flow.write,
  });
};
