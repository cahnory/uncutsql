import { prefixed, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import type { CreateTableHeader } from "../create-table-header.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";
import type { Query } from "../query/types.ts";

/** CREATE TABLE AS over a query of the expression type `Self`. */
export interface CreateTableAs<Self extends ExpressionNode = Expression> extends CreateTableHeader {
  readonly _tag: "CreateTableAs";
  readonly query: Query<Self>;
}

/** The part of a CREATE TABLE AS statement after its header. */
export type CreateTableAsDefinition<Self extends ExpressionNode = Expression> = Pick<
  CreateTableAs<Self>,
  "_tag" | "query"
>;

/** Builds `AS query`, over the query of a schema statement. */
export const createTableAsRule = <Self extends ExpressionNode>(
  query: Codec<Query<Self>>,
): Codec<CreateTableAsDefinition<Self>> =>
  transform(prefixed(keyword("AS"), query, " "), {
    decode: (query): CreateTableAsDefinition<Self> => ({ _tag: "CreateTableAs", query }),
    encode: (value: CreateTableAsDefinition<Self>) => value.query,
  });
