import { prefixed, transform } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import { keyword } from "../operators/keyword.ts";
import type { CreateTableHeader } from "./create-table-header.ts";
import type { Query } from "./query/types.ts";

export interface CreateTableAs extends CreateTableHeader {
  readonly _tag: "CreateTableAs";
  readonly query: Query;
}

export const createTableAsDefinition = transform(
  prefixed(keyword("AS"), grammar.queries.schema, " "),
  {
    decode: (query) => ({ _tag: "CreateTableAs" as const, query }),
    encode: (value: Pick<CreateTableAs, "_tag" | "query">) => value.query,
  },
);
