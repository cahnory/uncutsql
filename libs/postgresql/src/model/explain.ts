// `EXPLAIN` in replay (ADR 0075 Decision 10, planner decisions X5, X8 and X9 of PGS-07):
// PostgreSQL's refusals of the option combinations and the statement an `EXPLAIN` looks at.
import type { ExplainOptions } from "../codecs/explain.ts";
import type { Statement } from "../codecs/schema.ts";
import { copiedStatement } from "./copy.ts";

/**
 * The statement whose calls, names, labels and parameters `statement` shows: the one `EXPLAIN`
 * explains or `COPY (query) TO` runs. It is not the statement's effect.
 */
export const examinedStatement = (statement: Statement): Statement =>
  statement._tag === "Explain" ? statement.statement : copiedStatement(statement);

/**
 * Why PostgreSQL refuses a combination of `EXPLAIN` options, in the order of
 * `ParseExplainOptionList`. An absent `TIMING` follows `ANALYZE`.
 */
export const explainOptionRefusal = (options: ExplainOptions = {}): string | undefined => {
  const { analyze = false, genericPlan, serialize = "none", timing, wal } = options;
  if (!analyze) {
    if (wal === true) {
      return "EXPLAIN option WAL requires ANALYZE";
    }
    if (timing === true) {
      return "EXPLAIN option TIMING requires ANALYZE";
    }
    if (serialize !== "none") {
      return "EXPLAIN option SERIALIZE requires ANALYZE";
    }
  }
  return analyze && genericPlan === true
    ? "EXPLAIN options ANALYZE and GENERIC_PLAN cannot be used together"
    : undefined;
};
