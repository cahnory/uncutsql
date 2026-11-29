import { prefixed, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import type { CreateTableHeader } from "../create-table-header.ts";
import type { Query } from "../query/types.ts";

export interface CreateTableAs extends CreateTableHeader {
  readonly _tag: "CreateTableAs";
  readonly query: Query;
}

/** The part of a CREATE TABLE AS statement after its header. */
export type CreateTableAsDefinition = Pick<CreateTableAs, "_tag" | "query">;

/** Builds `AS query`, over the query of a schema statement. */
export const createTableAsRule = (query: Codec<Query>): Codec<CreateTableAsDefinition> =>
  transform(prefixed(keyword("AS"), query, " "), {
    decode: (query): CreateTableAsDefinition => ({ _tag: "CreateTableAs", query }),
    encode: (value: CreateTableAsDefinition) => value.query,
  });
