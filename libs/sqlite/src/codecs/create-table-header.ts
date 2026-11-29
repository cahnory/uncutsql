import { alternatives, prefixed, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { frozen } from "../lexer/frozen.ts";
import { flag, ifNotExists } from "../operators/flag.ts";
import { keyword } from "../operators/keyword.ts";
import type { TableReference } from "./table-reference.ts";

export interface CreateTableHeader {
  readonly ifNotExists: boolean;
  readonly name: string;
  readonly schema?: string;
  readonly temporary: boolean;
}

/** The relation kinds whose CREATE statements share a header. */
export type RelationKind = "TABLE" | "VIEW" | "TRIGGER";

/** `CREATE [TEMP] <kind> [IF NOT EXISTS] <reference>`. */
export const createRelationHeader = (
  kind: RelationKind,
  tableReference: Codec<TableReference>,
): Codec<CreateTableHeader> =>
  prefixed(
    keyword("CREATE"),
    transform(
      struct(
        {
          temporary: flag(alternatives(keyword("TEMPORARY"), keyword("TEMP"))),
          kindKeyword: keyword(kind),
          ifNotExists,
          reference: tableReference,
        },
        " ",
      ),
      {
        decode: ({ ifNotExists, reference, temporary }): CreateTableHeader => ({
          ifNotExists,
          temporary,
          ...reference,
        }),
        encode: (value: CreateTableHeader) => ({
          ifNotExists: value.ifNotExists,
          kindKeyword: undefined,
          reference: {
            name: value.name,
            ...(value.schema === undefined ? {} : { schema: value.schema }),
          },
          temporary: value.temporary,
        }),
      },
    ),
    " ",
  );

/** One CREATE header per relation kind. */
export type CreateHeaders = Readonly<Record<RelationKind, Codec<CreateTableHeader>>>;

/** The CREATE headers over one table reference. */
export const createRelationHeaders = (tableReference: Codec<TableReference>): CreateHeaders =>
  frozen({
    TABLE: createRelationHeader("TABLE", tableReference),
    TRIGGER: createRelationHeader("TRIGGER", tableReference),
    VIEW: createRelationHeader("VIEW", tableReference),
  });
