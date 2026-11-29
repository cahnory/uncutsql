import { located, prefixed, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import type { Query } from "../query/types.ts";
import type { ExistsExpression, SubqueryExpression } from "./types.ts";

export const subqueryExpression = <Self>(
  query: Codec<Query<Self>>,
): Codec<SubqueryExpression<Self>> =>
  located(
    "SubqueryExpression",
    transform(parenthesized(query), {
      decode: (query): SubqueryExpression<Self> => ({ _tag: "SubqueryExpression", query }),
      encode: (value: SubqueryExpression<Self>) => value.query,
    }),
  );

export const existsExpression = <Self>(query: Codec<Query<Self>>): Codec<ExistsExpression<Self>> =>
  located(
    "ExistsExpression",
    transform(prefixed(keyword("EXISTS"), parenthesized(query), " "), {
      decode: (query): ExistsExpression<Self> => ({ _tag: "ExistsExpression", query }),
      encode: (value: ExistsExpression<Self>) => value.query,
    }),
  );
