import { test } from "node:test";

import { refusalConformance } from "@uncutsql/conformance";
import type { RefusingForm } from "@uncutsql/conformance";

import { assemblePostgresqlGrammar, postgresqlGrammarRules } from "../src/grammar.ts";

/** Expression starts of every kind, and tokens that start none. */
const sources = [
  "a",
  "a.b",
  'a."B"',
  '"Quoted"',
  '""',
  "t.*",
  "f(1)",
  "s.f(x)",
  "coalesce(a, 1)",
  "nullif(a, b)",
  "greatest(1)",
  "current_date",
  "current_timestamp(3)",
  "extract(year from d)",
  "row(1, 2)",
  "any(x)",
  "1",
  "1.5e3",
  ".5",
  "1e",
  "12abc",
  "'text'",
  "E'esc'",
  "e",
  "U&'x'",
  "B'01'",
  "$1",
  "$$body$$",
  "date '2024-01-01'",
  "int4 '1'",
  "true",
  "false",
  "null",
  "not a",
  "-1",
  "+a",
  "~a",
  "CASE WHEN a THEN 1 END",
  "CAST(a AS int)",
  "ARRAY[1, 2]",
  "ARRAY(SELECT 1)",
  "EXISTS (SELECT 1)",
  "(SELECT 1)",
  "(1)",
  "(1, 2)",
  "[1]",
  ")",
  ",",
  ";",
  "::int",
  "* 2",
  "= 1",
  "/* unclosed",
  "",
];

test("every primary form refuses exactly where its decoder fails", () => {
  const modes: Readonly<Record<string, RefusingForm>>[] = [];
  assemblePostgresqlGrammar({
    ...postgresqlGrammarRules,
    expressionMembers: (context, lexical, subquery) => {
      const members = postgresqlGrammarRules.expressionMembers(context, lexical, subquery);
      modes.push(members);
      return members;
    },
  });
  // The full mode and the b_expr mode build their own record.
  for (const members of modes) {
    refusalConformance(members, sources);
  }
});
