// What core concludes about the values PostgreSQL's data flows assign. Shared by
// `data-flow-domains.test.ts` and `native/fit-differential.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { domainOf, fitsInto } from "@uncutsql/core";
import type { DataFlow } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

/** The data flow of the last statement of `sql`. */
export const lastFlow = (sql: string): DataFlow =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast))).at(
    -1,
  ) as DataFlow;

const assigned = (statement: DataFlow, column: string) => {
  const { domains } = statement;
  assert.ok(domains);
  const { value } = statement.assignments.find((item) => item.column === column)!;
  const { accepts } = domains.targets.find((item) => item.column === column)!;
  const source = domainOf(
    value,
    (read) =>
      domains.reads.find(
        (item) => item.column.column === read.column && item.column.table.name === read.table.name,
      )?.holds,
  );
  return { accepts, domains, outcome: fitsInto(source, accepts), source, value };
};

/** The fit verdict of one assigned column of a statement. */
export const verdict = (statement: DataFlow, column: string) =>
  assigned(statement, column).outcome._tag;

/** The dialect's answer where core asks for one (ADR 0049 encoding E2), else `undefined`. */
export const guardAnswer = (statement: DataFlow, column: string) => {
  const { accepts, domains, outcome, source, value } = assigned(statement, column);
  if (outcome._tag !== "MayNotFit" || (value._tag === "Convert" && value.kind === "explicit")) {
    return undefined;
  }
  return dialect.fitGuard!({
    column,
    model: domains.table!,
    reason: outcome.reason,
    rows: statement.rows,
    select: "all",
    source,
    table: statement.target!,
    target: accepts,
    write: statement.write,
  });
};
