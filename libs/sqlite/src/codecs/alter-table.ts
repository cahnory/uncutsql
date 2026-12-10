// `ALTER TABLE [schema.]t RENAME TO n | RENAME [COLUMN] a TO b | ADD [COLUMN] <column definition> |
// DROP [COLUMN] a | ADD [CONSTRAINT n] CHECK (e) | DROP CONSTRAINT n |
// ALTER [COLUMN] a SET NOT NULL | ALTER [COLUMN] a DROP NOT NULL` (ADR 0036 Decision 1,
// ADR 0047 Decision 4).
import { Effect } from "effect";

import {
  alternatives,
  EncodeError,
  located,
  make,
  optional,
  prefixed,
  struct,
  taggedUnion,
  transform,
} from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { flag } from "../operators/flag.ts";
import { keywordSequence } from "../operators/keyword-sequence.ts";
import { keyword } from "../operators/keyword.ts";
import { lexeme } from "../operators/lexeme.ts";
import type { Named } from "../operators/named-constraint.ts";
import { notNullColumnConstraint } from "./column-constraint/not-null-column-constraint.ts";
import type { ColumnDefinition } from "./column-definition/column-definition-rule.ts";
import type { ConflictAction } from "./conflict-clause.ts";
import type { Expression } from "./expression/types.ts";
import type { SqliteLexical } from "./lexical.ts";
import type { CheckTableConstraint } from "./table-constraint/check-table-constraint.ts";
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

export interface AlterTableAddCheck<Self = Expression> {
  readonly _tag: "AlterTableAddCheck";
  /** The added table constraint. */
  readonly constraint: Named<CheckTableConstraint<Self>>;
  /** The table's name. */
  readonly name: string;
  readonly schema?: string;
}

export interface AlterTableDropConstraint {
  readonly _tag: "AlterTableDropConstraint";
  /** The constraint's name. */
  readonly constraint: string;
  /** The table's name. */
  readonly name: string;
  readonly schema?: string;
}

export interface AlterTableSetNotNull {
  readonly _tag: "AlterTableSetNotNull";
  readonly column: string;
  /** Present when the optional word `COLUMN` is written. */
  readonly columnKeyword?: true;
  /** The table's name. */
  readonly name: string;
  readonly onConflict?: ConflictAction;
  readonly schema?: string;
}

export interface AlterTableDropNotNull {
  readonly _tag: "AlterTableDropNotNull";
  readonly column: string;
  /** Present when the optional word `COLUMN` is written. */
  readonly columnKeyword?: true;
  /** The table's name. */
  readonly name: string;
  readonly schema?: string;
}

export type AlterTableStatement<Column = ColumnDefinition, Self = Expression> =
  | AlterTableDropColumn
  | AlterTableRename
  | AlterTableRenameColumn
  | AlterTableAddColumn<Column>
  | AlterTableAddCheck<Self>
  | AlterTableDropConstraint
  | AlterTableSetNotNull
  | AlterTableDropNotNull;

/** A statement without its table reference. */
type Action<Statement> = Statement extends unknown ? Omit<Statement, "name" | "schema"> : never;

/** The rules ALTER TABLE is built from. */
export interface AlterTableRules<Column, Self, E = never, R = never> {
  /** The table constraint that `ADD CHECK` adds. */
  readonly check: Codec<CheckTableConstraint<Self>>;
  readonly columnDefinition: Codec<Column, E, R>;
  /** The table reference, the constraint labels, and the new table and column names. */
  readonly lexical: SqliteLexical;
}

/** Builds ALTER TABLE without terminator. */
export const alterTableRule = <Column, Self = Expression, E = never, R = never>({
  check,
  columnDefinition,
  lexical: {
    constraintLabels: { constraintLabel },
    names: { nameIdentifier },
    tableReference,
  },
}: AlterTableRules<Column, Self, E, R>): Codec<AlterTableStatement<Column, Self>, E, R> => {
  /** `DROP [COLUMN]` and `ALTER [COLUMN]` keep the word only when it is written. */
  const columnWord = transform(flag(keyword("COLUMN")), {
    decode: (written) => (written ? (true as const) : undefined),
    encode: (written: true | undefined) => written === true,
  });
  const written = (columnKeyword: true | undefined) =>
    columnKeyword === undefined ? {} : { columnKeyword };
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
  const addColumn = transform(
    struct({ columnKeyword: flag(keyword("COLUMN")), column: columnDefinition }, " "),
    {
      decode: (value) => ({ _tag: "AlterTableAddColumn" as const, ...value }),
      encode: ({ column, columnKeyword }: { column: Column; columnKeyword: boolean }) => ({
        column,
        columnKeyword,
      }),
    },
  );
  const addCheck = transform(
    lexeme(
      located(
        "TableConstraint",
        struct({ label: optional(constraintLabel), constraint: check }, " "),
      ),
    ),
    {
      decode: ({ constraint, label }) => ({
        _tag: "AlterTableAddCheck" as const,
        constraint: label === undefined ? constraint : { ...constraint, name: label },
      }),
      encode: ({ constraint }: { constraint: Named<CheckTableConstraint<Self>> }) => ({
        constraint,
        label: constraint.name,
      }),
    },
  );
  const dropColumn = transform(struct({ columnKeyword: columnWord, column: nameIdentifier }, " "), {
    decode: ({ column, columnKeyword }) => ({
      _tag: "AlterTableDropColumn" as const,
      column,
      ...written(columnKeyword),
    }),
    encode: ({ column, columnKeyword }: { column: string; columnKeyword?: true }) => ({
      column,
      columnKeyword,
    }),
  });
  const dropConstraint = transform(prefixed(keyword("CONSTRAINT"), nameIdentifier, " "), {
    decode: (constraint) => ({ _tag: "AlterTableDropConstraint" as const, constraint }),
    encode: (value: { readonly constraint: string }) => value.constraint,
  });
  // The forms that share a first word are one choice after it: a prefix commits to its body.
  const add = prefixed(
    keyword("ADD"),
    taggedUnion({
      // `CONSTRAINT` and `CHECK` come before the column.
      AlterTableAddCheck: addCheck,

      AlterTableAddColumn: addColumn,
    }),
    " ",
  );
  const drop = prefixed(
    keyword("DROP"),
    taggedUnion({
      AlterTableDropConstraint: dropConstraint,

      AlterTableDropColumn: dropColumn,
    }),
    " ",
  );
  const notNullChange = taggedUnion({
    SetNotNull: transform(prefixed(keyword("SET"), notNullColumnConstraint, " "), {
      decode: ({ onConflict }) => ({
        _tag: "SetNotNull" as const,
        ...(onConflict === undefined ? {} : { onConflict }),
      }),
      encode: ({ onConflict }: { readonly onConflict?: ConflictAction }) => ({
        _tag: "NotNull" as const,
        ...(onConflict === undefined ? {} : { onConflict }),
      }),
    }),
    DropNotNull: transform(keywordSequence(["DROP", "NOT", "NULL"]), {
      decode: () => ({ _tag: "DropNotNull" as const }),
      encode: (_value: { readonly _tag: "DropNotNull" }) => undefined,
    }),
  });
  const alterColumn = transform(
    prefixed(
      keyword("ALTER"),
      struct({ columnKeyword: columnWord, column: nameIdentifier, change: notNullChange }, " "),
      " ",
    ),
    {
      decode: ({ change, column, columnKeyword }) => {
        const target = { column, ...written(columnKeyword) };
        return change._tag === "DropNotNull"
          ? { _tag: "AlterTableDropNotNull" as const, ...target }
          : {
              _tag: "AlterTableSetNotNull" as const,
              ...target,
              ...(change.onConflict === undefined ? {} : { onConflict: change.onConflict }),
            };
      },
      encode: (value: Action<AlterTableDropNotNull | AlterTableSetNotNull>) => ({
        change:
          value._tag === "AlterTableDropNotNull"
            ? { _tag: "DropNotNull" as const }
            : {
                _tag: "SetNotNull" as const,
                ...(value.onConflict === undefined ? {} : { onConflict: value.onConflict }),
              },
        column: value.column,
        columnKeyword: value.columnKeyword,
      }),
    },
  );
  // Each statement tag and the codec that writes it: several tags share a first word.
  const actions: Readonly<Record<AlterTableStatement["_tag"], { readonly encode: unknown }>> = {
    AlterTableAddCheck: add,
    AlterTableAddColumn: add,
    AlterTableDropColumn: drop,
    AlterTableDropConstraint: drop,
    AlterTableDropNotNull: alterColumn,
    AlterTableRename: rename,
    AlterTableRenameColumn: renameColumn,
    AlterTableSetNotNull: alterColumn,
  };
  const choice = alternatives(
    rename as Codec<unknown, E, R>,
    renameColumn as Codec<unknown, E, R>,
    add as Codec<unknown, E, R>,
    drop as Codec<unknown, E, R>,
    alterColumn as Codec<unknown, E, R>,
  );
  const action = make<unknown, E, R>({
    decode: choice.decode,
    encode: (value) =>
      (actions[(value as AlterTableStatement)._tag] as Codec<unknown, E, R>).encode(value),
  });
  const syntax = prefixed(
    keywordSequence(["ALTER", "TABLE"]),
    transform(
      struct(
        {
          reference: tableReference,
          action,
        },
        " ",
      ),
      {
        decode: ({ action, reference }) =>
          ({
            ...(action as Action<AlterTableStatement<Column, Self>>),
            ...reference,
          }) as AlterTableStatement<Column, Self>,
        encode: (value: AlterTableStatement<Column, Self>) => ({
          action: value as never,
          reference: (value.schema === undefined
            ? { name: value.name }
            : { name: value.name, schema: value.schema }) as TableReference,
        }),
      },
    ),
    " ",
  );
  return make<AlterTableStatement<Column, Self>, E, R>({
    decode: syntax.decode as Codec<AlterTableStatement<Column, Self>, E, R>["decode"],
    encode: (value) =>
      Object.hasOwn(actions, value._tag)
        ? (syntax.encode(value) as Effect.Effect<string, EncodeError, R>)
        : Effect.fail(new EncodeError({ message: "Expected an ALTER TABLE statement" })),
  });
};
