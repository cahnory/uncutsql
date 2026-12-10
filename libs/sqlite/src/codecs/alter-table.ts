// `ALTER TABLE [schema.]t RENAME TO n | RENAME [COLUMN] a TO b | ADD [COLUMN] <column definition> |
// DROP [COLUMN] a` (ADR 0036 Decision 1, ADR 0047 Decision 4).
import { Effect } from "effect";

import { EncodeError, make, prefixed, struct, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { flag } from "../operators/flag.ts";
import { keywordSequence } from "../operators/keyword-sequence.ts";
import { keyword } from "../operators/keyword.ts";
import type { ColumnDefinition } from "./column-definition/column-definition-rule.ts";
import type { SqliteLexical } from "./lexical.ts";
import type { TableReference } from "./table-reference.ts";

export interface AlterTableRename {
  readonly _tag: "AlterTableRename";
  /** The table's name before the statement. */
  readonly name: string;
  readonly newName: string;
  readonly schema?: string;
}

export interface AlterTableRenameColumn {
  readonly _tag: "AlterTableRenameColumn";
  /** The column's name before the statement. */
  readonly column: string;
  /** Whether the optional word `COLUMN` is written. */
  readonly columnKeyword: boolean;
  /** The table's name. */
  readonly name: string;
  readonly newColumn: string;
  readonly schema?: string;
}

export interface AlterTableAddColumn<Column = ColumnDefinition> {
  readonly _tag: "AlterTableAddColumn";
  readonly column: Column;
  /** Whether the optional word `COLUMN` is written. */
  readonly columnKeyword: boolean;
  /** The table's name. */
  readonly name: string;
  readonly schema?: string;
}

export interface AlterTableDropColumn {
  readonly _tag: "AlterTableDropColumn";
  readonly column: string;
  /** Present when the optional word `COLUMN` is written. */
  readonly columnKeyword?: true;
  /** The table's name. */
  readonly name: string;
  readonly schema?: string;
}

export type AlterTableStatement<Column = ColumnDefinition> =
  | AlterTableDropColumn
  | AlterTableRename
  | AlterTableRenameColumn
  | AlterTableAddColumn<Column>;

type Action<Column> =
  | {
      readonly _tag: "AlterTableDropColumn";
      readonly column: string;
      readonly columnKeyword?: true;
    }
  | { readonly _tag: "AlterTableRename"; readonly newName: string }
  | {
      readonly _tag: "AlterTableRenameColumn";
      readonly column: string;
      readonly columnKeyword: boolean;
      readonly newColumn: string;
    }
  | {
      readonly _tag: "AlterTableAddColumn";
      readonly column: Column;
      readonly columnKeyword: boolean;
    };

/** The rules ALTER TABLE is built from. */
export interface AlterTableRules<Column, E = never, R = never> {
  readonly columnDefinition: Codec<Column, E, R>;
  /** The table reference, and the new table and column names. */
  readonly lexical: SqliteLexical;
}

/** Builds ALTER TABLE without terminator. */
export const alterTableRule = <Column, E = never, R = never>({
  columnDefinition,
  lexical: {
    names: { nameIdentifier },
    tableReference,
  },
}: AlterTableRules<Column, E, R>): Codec<AlterTableStatement<Column>, E, R> => {
  const rename = transform(prefixed(keywordSequence(["RENAME", "TO"]), nameIdentifier, " "), {
    decode: (newName) => ({ _tag: "AlterTableRename" as const, newName }),
    encode: (value: { readonly newName: string }) => value.newName,
  });
  const renameColumn = transform(
    prefixed(
      keyword("RENAME"),
      struct(
        {
          columnKeyword: flag(keyword("COLUMN")),
          column: nameIdentifier,
          newColumn: prefixed(keyword("TO"), nameIdentifier, " "),
        },
        " ",
      ),
      " ",
    ),
    {
      decode: (value) => ({ _tag: "AlterTableRenameColumn" as const, ...value }),
      encode: ({
        column,
        columnKeyword,
        newColumn,
      }: {
        column: string;
        columnKeyword: boolean;
        newColumn: string;
      }) => ({ column, columnKeyword, newColumn }),
    },
  );
  const add = transform(
    prefixed(
      keyword("ADD"),
      struct({ columnKeyword: flag(keyword("COLUMN")), column: columnDefinition }, " "),
      " ",
    ),
    {
      decode: (value) => ({ _tag: "AlterTableAddColumn" as const, ...value }),
      encode: ({ column, columnKeyword }: { column: Column; columnKeyword: boolean }) => ({
        column,
        columnKeyword,
      }),
    },
  );
  const drop = transform(
    prefixed(
      keyword("DROP"),
      struct({ columnKeyword: flag(keyword("COLUMN")), column: nameIdentifier }, " "),
      " ",
    ),
    {
      decode: ({ column, columnKeyword }) => ({
        _tag: "AlterTableDropColumn" as const,
        column,
        ...(columnKeyword ? { columnKeyword: true as const } : {}),
      }),
      encode: ({ column, columnKeyword }: { column: string; columnKeyword?: true }) => ({
        column,
        columnKeyword: columnKeyword === true,
      }),
    },
  );
  const syntax = prefixed(
    keywordSequence(["ALTER", "TABLE"]),
    transform(
      struct(
        {
          reference: tableReference,
          action: taggedUnion({
            AlterTableRename: rename,
            AlterTableRenameColumn: renameColumn,
            AlterTableAddColumn: add,
            AlterTableDropColumn: drop,
          }),
        },
        " ",
      ),
      {
        decode: ({ action, reference }) =>
          ({ ...(action as Action<Column>), ...reference }) as AlterTableStatement<Column>,
        encode: (value: AlterTableStatement<Column>) => ({
          action: value as never,
          reference: (value.schema === undefined
            ? { name: value.name }
            : { name: value.name, schema: value.schema }) as TableReference,
        }),
      },
    ),
    " ",
  );
  return make<AlterTableStatement<Column>, E, R>({
    decode: syntax.decode as Codec<AlterTableStatement<Column>, E, R>["decode"],
    encode: (value) =>
      value._tag === "AlterTableRename" ||
      value._tag === "AlterTableRenameColumn" ||
      value._tag === "AlterTableAddColumn" ||
      value._tag === "AlterTableDropColumn"
        ? (syntax.encode(value) as Effect.Effect<string, EncodeError, R>)
        : Effect.fail(new EncodeError({ message: "Expected an ALTER TABLE statement" })),
  });
};
