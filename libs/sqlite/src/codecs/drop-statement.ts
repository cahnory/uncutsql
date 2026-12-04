// `DROP TABLE | INDEX | VIEW | TRIGGER [IF EXISTS] [schema.]name` (ADR 0036 Decision 1).
import { Effect } from "effect";

import { EncodeError, make, prefixed, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { flag } from "../operators/flag.ts";
import { keywordChoice } from "../operators/keyword-choice.ts";
import { keyword } from "../operators/keyword.ts";
import type { SqliteLexical } from "./lexical.ts";
import type { TableReference } from "./table-reference.ts";

interface Drop<Tag extends string> {
  readonly _tag: Tag;
  readonly ifExists: boolean;
  readonly name: string;
  readonly schema?: string;
}

export type DropTable = Drop<"DropTable">;
export type DropIndex = Drop<"DropIndex">;
export type DropView = Drop<"DropView">;
export type DropTrigger = Drop<"DropTrigger">;
export type DropStatement = DropTable | DropIndex | DropView | DropTrigger;

const tags = {
  INDEX: "DropIndex",
  TABLE: "DropTable",
  TRIGGER: "DropTrigger",
  VIEW: "DropView",
} as const;
type Kind = keyof typeof tags;
const kinds: Readonly<Record<DropStatement["_tag"], Kind>> = {
  DropIndex: "INDEX",
  DropTable: "TABLE",
  DropTrigger: "TRIGGER",
  DropView: "VIEW",
};

/** Builds the four DROP statements without terminator, over the names of `lexical`. */
export const dropStatementRule = ({ tableReference }: SqliteLexical): Codec<DropStatement> => {
  const syntax = prefixed(
    keyword("DROP"),
    transform(
      struct(
        {
          kind: keywordChoice(["TABLE", "INDEX", "VIEW", "TRIGGER"]),
          ifExists: flag(prefixed(keyword("IF"), keyword("EXISTS"), " ")),
          reference: tableReference,
        },
        " ",
      ),
      {
        decode: ({ ifExists, kind, reference }): DropStatement => ({
          _tag: tags[kind],
          ifExists,
          ...reference,
        }),
        encode: ({ _tag, ifExists, name, schema }: DropStatement) => ({
          ifExists,
          kind: kinds[_tag],
          reference: (schema === undefined ? { name } : { name, schema }) as TableReference,
        }),
      },
    ),
    " ",
  );
  return make<DropStatement>({
    decode: syntax.decode,
    encode: (value) =>
      Object.hasOwn(kinds, value._tag)
        ? syntax.encode(value)
        : Effect.fail(new EncodeError({ message: "Expected a DROP statement" })),
  });
};
