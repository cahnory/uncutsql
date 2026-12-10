import { test } from "node:test";

import { Effect } from "effect";

import { lazy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { refusalConformance } from "@uncutsql/conformance";
import type { RefusingForm } from "@uncutsql/conformance";

import { query } from "../src/codecs/query/query.ts";
import { expressionRule, grammar, sqliteExpressionMembers } from "../src/index.ts";
import type { Expression } from "../src/index.ts";

/** Expression starts of every kind, and tokens that start none. */
const sources = [
  "a",
  "a.b.c",
  '"Quoted"',
  "`tick`",
  "[bracket]",
  "'text'",
  "x'00'",
  "X'0'",
  "x",
  "1",
  "0x1F",
  ".5",
  "1.",
  "1abc",
  "?",
  "?1",
  ":name",
  "@name",
  "$name",
  "$",
  "true",
  "FALSE",
  "current_date",
  "null",
  "not a",
  "-1",
  "+a",
  "~a",
  "CASE WHEN a THEN 1 END",
  "CAST(a AS TEXT)",
  "EXISTS (SELECT 1)",
  "RAISE(IGNORE)",
  "f(1)",
  "count(*)",
  "(SELECT 1)",
  "(1)",
  "(1, 2)",
  ")",
  ",",
  ";",
  "* 2",
  "= 1",
  "/* unclosed",
  "",
];

test("every primary form refuses exactly where its decoder fails", () => {
  let forms: Readonly<Record<string, RefusingForm>> | undefined;
  const expression: Codec<Expression> = lazy(() =>
    expressionRule({
      lexical: grammar.lexical,
      members: (context) => {
        const members = sqliteExpressionMembers(context);
        forms = members;
        return members;
      },
      query: lazy(() => query(expression, grammar.lexical)),
    }),
  );
  // The record is built by the first use.
  Effect.runSync(Effect.result(expression.decode({ offset: 0, source: "1" })));
  refusalConformance(forms!, sources);
});
