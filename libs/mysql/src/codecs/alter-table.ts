import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  anyOf,
  encodeTableName,
  finish,
  member,
  memberUnion,
  need,
  nonEmpty,
  peek,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { Reader, TableName } from "./create-table/clauses.ts";
import type {
  CharacterSetOption,
  CheckElement,
  CollateOption,
  ColumnDefinition,
  DefaultAttribute,
  ForeignKeyElement,
  IndexElement,
  PrimaryKeyElement,
  TableElement,
  UniqueElement,
} from "./create-table/types.ts";
import { encodeError } from "./expression/members.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";
import { notSupportedYet, refuseUnread } from "./unsupported.ts";
import type { Unread } from "./unsupported.ts";

/** `FIRST` or `AFTER column`. */
export type ColumnPosition = { readonly first: true } | { readonly after: string };

/** `ADD COLUMN definition [FIRST | AFTER c]` and `MODIFY COLUMN …`. */
interface PlacedColumn {
  readonly _tag: "AddColumn" | "ModifyColumn";
  readonly column: ColumnDefinition;
  readonly position?: ColumnPosition;
}

/** `CHANGE COLUMN name definition [FIRST | AFTER c]`; the definition holds the new name. */
interface ChangedColumn {
  readonly _tag: "ChangeColumn";
  readonly column: ColumnDefinition;
  readonly name: string;
  readonly position?: ColumnPosition;
}

interface DroppedColumn {
  readonly _tag: "DropColumn";
  readonly column: string;
}

interface RenamedColumn {
  readonly _tag: "RenameColumn";
  readonly name: string;
  readonly target: string;
}

/** `ALTER COLUMN column SET DEFAULT {literal | (expression)}` and `… DROP DEFAULT`. */
type AlteredDefault =
  | { readonly _tag: "SetDefault"; readonly column: string; readonly value: DefaultAttribute }
  | { readonly _tag: "DropDefault"; readonly column: string };

/** `[DEFAULT] CHARACTER SET [=] charset [[DEFAULT] COLLATE [=] collation]`. */
interface DefaultCharset {
  readonly _tag: "DefaultCharset";
  readonly charset: string;
  readonly collation?: string;
}

/** `ADD [CONSTRAINT [symbol]] PRIMARY KEY (…)`. */
type AddedPrimaryKey = { readonly _tag: "AddPrimaryKey" } & Omit<PrimaryKeyElement, "_tag">;

/** `ADD` followed by an index, `CHECK` or `FOREIGN KEY` table element. */
type AddedElement =
  | { readonly _tag: "AddIndex"; readonly element: IndexElement | UniqueElement }
  | { readonly _tag: "AddCheck"; readonly element: CheckElement }
  | { readonly _tag: "AddForeignKey"; readonly element: ForeignKeyElement };

/**
 * `DROP {INDEX | KEY} name`, `DROP FOREIGN KEY name`, `DROP CHECK name` and, in the grammars
 * that read it, `DROP CONSTRAINT name`.
 */
interface DroppedKey {
  readonly _tag: "DropCheck" | "DropConstraint" | "DropForeignKey" | "DropIndex";
  readonly name: string;
}

/** `DROP PRIMARY KEY`. */
interface DroppedPrimaryKey {
  readonly _tag: "DropPrimaryKey";
}

/** `RENAME {INDEX | KEY} name TO target`. */
interface RenamedIndex {
  readonly _tag: "RenameIndex";
  readonly name: string;
  readonly target: string;
}

/** One action of `ALTER TABLE`. */
export type AlterTableAction =
  | AddedElement
  | AddedPrimaryKey
  | AlteredDefault
  | ChangedColumn
  | DefaultCharset
  | DroppedColumn
  | DroppedKey
  | DroppedPrimaryKey
  | PlacedColumn
  | RenamedColumn
  | RenamedIndex;

/** `ALTER TABLE [db.]name action [, …]`. */
export interface AlterTable {
  readonly _tag: "AlterTable";
  /** At least one. */
  readonly actions: readonly AlterTableAction[];
  readonly table: TableName;
}

/** The codecs ALTER TABLE is built from. */
export interface AlterTableRules {
  readonly characterSet: Codec<CharacterSetOption>;
  readonly collate: Codec<CollateOption>;
  readonly columnDefinition: Codec<ColumnDefinition>;
  readonly defaultAttribute: Codec<DefaultAttribute>;
  /** Whether `DROP CONSTRAINT name` is read. */
  readonly dropConstraint: boolean;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
  readonly tableElement: Codec<TableElement>;
}

/** Builds one `ALTER TABLE` action. An action it does not read fails uncommitted. */
export const alterTableActionRule = ({
  characterSet,
  collate,
  columnDefinition,
  defaultAttribute,
  dropConstraint,
  names,
  syntax,
  tableElement,
}: AlterTableRules): Codec<AlterTableAction> => {
  const { keyword, openParen, phrase, rejectAt } = syntax;
  const words = {
    after: keyword("AFTER"),
    drop: keyword("DROP"),
    dropDefault: phrase("DROP DEFAULT"),
    first: keyword("FIRST"),
    set: keyword("SET"),
    to: keyword("TO"),
  };
  const name = (value: string) => names.identifier.encode(value);

  /** The forms of `ADD`, `MODIFY` and `CHANGE COLUMN` that are not read. */
  const definitionForms = (verb: string): readonly Unread[] => [
    [phrase("IF NOT EXISTS"), `${verb} COLUMN IF NOT EXISTS`],
    [phrase("IF EXISTS"), `${verb} COLUMN IF EXISTS`],
    [openParen, `${verb} COLUMN (…)`],
  ];

  const decodePosition = (
    state: Reader,
  ): Effect.Effect<{ position?: ColumnPosition }, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.first)) !== undefined) {
        return { position: { first: true as const } };
      }
      return (yield* take(state, words.after)) === undefined
        ? {}
        : { position: { after: yield* need(state, names.identifier) } };
    });

  const encodePosition = (position: ColumnPosition | undefined) =>
    position === undefined
      ? Effect.succeed("")
      : "first" in position
        ? Effect.succeed(" FIRST")
        : Effect.map(name(position.after), (after) => ` AFTER ${after}`);

  const definition = (tag: PlacedColumn["_tag"], verb: "ADD" | "MODIFY") => {
    const forms = definitionForms(verb);
    return member<PlacedColumn>(
      `${verb} COLUMN`,
      phrase(`${verb} COLUMN`),
      (state) =>
        Effect.gen(function* () {
          yield* refuseUnread(syntax, state, forms);
          const column = yield* need(state, columnDefinition);
          return { _tag: tag, column, ...(yield* decodePosition(state)) } as PlacedColumn;
        }),
      (value) =>
        Effect.gen(function* () {
          const text = yield* columnDefinition.encode(value.column);
          return `${verb} COLUMN ${text}${yield* encodePosition(value.position)}`;
        }),
    );
  };

  const change = member<ChangedColumn>(
    "CHANGE COLUMN",
    phrase("CHANGE COLUMN"),
    (state) =>
      Effect.gen(function* () {
        yield* refuseUnread(syntax, state, definitionForms("CHANGE"));
        const old = yield* need(state, names.identifier);
        const column = yield* need(state, columnDefinition);
        return {
          _tag: "ChangeColumn" as const,
          column,
          name: old,
          ...(yield* decodePosition(state)),
        };
      }),
    (value) =>
      Effect.gen(function* () {
        const old = yield* name(value.name);
        const text = yield* columnDefinition.encode(value.column);
        return `CHANGE COLUMN ${old} ${text}${yield* encodePosition(value.position)}`;
      }),
  );

  const dropForms: readonly Unread[] = [[phrase("IF EXISTS"), "DROP COLUMN IF EXISTS"]];
  const dropBehaviour: readonly Unread[] = ["RESTRICT", "CASCADE"].map(
    (word) => [keyword(word), `DROP COLUMN … ${word}`] as const,
  );
  const drop = member<DroppedColumn>(
    "DROP COLUMN",
    phrase("DROP COLUMN"),
    (state) =>
      Effect.gen(function* () {
        yield* refuseUnread(syntax, state, dropForms);
        const column = yield* need(state, names.identifier);
        yield* refuseUnread(syntax, state, dropBehaviour);
        return { _tag: "DropColumn" as const, column };
      }),
    (value) => Effect.map(name(value.column), (column) => `DROP COLUMN ${column}`),
  );

  const rename = member<RenamedColumn>(
    "RENAME COLUMN",
    phrase("RENAME COLUMN"),
    (state) =>
      Effect.gen(function* () {
        const old = yield* need(state, names.identifier);
        yield* need(state, words.to);
        const target = yield* need(state, names.identifier);
        return { _tag: "RenameColumn" as const, name: old, target };
      }),
    (value) =>
      Effect.gen(function* () {
        return `RENAME COLUMN ${yield* name(value.name)} TO ${yield* name(value.target)}`;
      }),
  );

  const literalOnly = "a literal or (expression) after SET DEFAULT";
  const visibility: readonly Unread[] = ["VISIBLE", "INVISIBLE"].map(
    (word) => [keyword(word), `ALTER COLUMN … SET ${word}`] as const,
  );
  const alterColumn = member<AlteredDefault>(
    "ALTER COLUMN",
    phrase("ALTER COLUMN"),
    (state) =>
      Effect.gen(function* () {
        const column = yield* need(state, names.identifier);
        if ((yield* take(state, words.dropDefault)) !== undefined) {
          return { _tag: "DropDefault" as const, column };
        }
        yield* need(state, words.set);
        yield* refuseUnread(syntax, state, visibility);
        const at = state.cursor;
        const value = yield* need(state, defaultAttribute);
        if ("now" in value) {
          return yield* rejectAt(at, literalOnly);
        }
        return { _tag: "SetDefault" as const, column, value };
      }),
    (value) =>
      Effect.gen(function* () {
        const column = yield* name(value.column);
        if (value._tag === "DropDefault") {
          return `ALTER COLUMN ${column} DROP DEFAULT`;
        }
        if (value.value?._tag !== "Default" || "now" in value.value) {
          return yield* encodeError(`Expected ${literalOnly}`);
        }
        return `ALTER COLUMN ${column} SET ${yield* defaultAttribute.encode(value.value)}`;
      }),
  );

  const defaultCharset = make<DefaultCharset>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const found = yield* take(state, characterSet);
        if (found === undefined) {
          return yield* Effect.fail(parseError(cursor, "DEFAULT CHARACTER SET"));
        }
        const collation = yield* take(state, collate);
        return finish(state, {
          _tag: "DefaultCharset" as const,
          charset: found.value.charset,
          ...(collation === undefined ? {} : { collation: collation.value.collation }),
        });
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const parts = [
          `DEFAULT ${yield* characterSet.encode({ _tag: "CharacterSet", charset: value.charset })}`,
        ];
        if (value.collation !== undefined) {
          parts.push(yield* collate.encode({ _tag: "Collate", collation: value.collation }));
        }
        return parts.join(" ");
      }),
  });

  const addWord = keyword("ADD");
  const elementStarts = [
    "CHECK",
    "CONSTRAINT",
    "FOREIGN",
    "FULLTEXT",
    "INDEX",
    "KEY",
    "PRIMARY",
    "SPATIAL",
    "UNIQUE",
  ].map((word) => keyword(word));
  // One codec for the four `ADD` forms: the element it reads gives the tag.
  const addElement = make<AddedElement | AddedPrimaryKey>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if ((yield* take(state, addWord)) === undefined) {
          return yield* Effect.fail(parseError(cursor, "ADD"));
        }
        let starts = false;
        for (const word of elementStarts) {
          starts ||= yield* peek(state, word);
        }
        if (!starts) {
          return yield* Effect.fail(parseError(cursor, "a key or constraint after ADD"));
        }
        const element = yield* need(state, tableElement);
        switch (element._tag) {
          case "PrimaryKey": {
            const { _tag: _, ...rest } = element;
            return finish(state, { _tag: "AddPrimaryKey" as const, ...rest });
          }
          case "Index":
          case "Unique":
            return finish(state, { _tag: "AddIndex" as const, element });
          case "Check":
            return finish(state, { _tag: "AddCheck" as const, element });
          case "ForeignKey":
            return finish(state, { _tag: "AddForeignKey" as const, element });
          default:
            return yield* Effect.fail(parseError(cursor, "a key or constraint after ADD", true));
        }
      }),
    encode: (value) => {
      let element: TableElement;
      if (value._tag === "AddPrimaryKey") {
        const { _tag: _, ...rest } = value;
        element = { _tag: "PrimaryKey", ...rest };
      } else {
        element = value.element;
      }
      return Effect.map(tableElement.encode(element), (text) => `ADD ${text}`);
    },
  });

  const dropKey = (
    tag: DroppedKey["_tag"],
    verb: string,
    leading: Codec<void> = phrase(verb),
  ): Codec<DroppedKey> =>
    member<DroppedKey>(
      verb,
      leading,
      (state) =>
        Effect.gen(function* () {
          yield* refuseUnread(syntax, state, [[phrase("IF EXISTS"), `${verb} IF EXISTS`]]);
          return { _tag: tag, name: yield* need(state, names.identifier) };
        }),
      (value) => Effect.map(name(value.name), (text) => `${verb} ${text}`),
    );

  // Left unread, the form is named as not supported yet by `ALTER TABLE`.
  const unreadDropConstraint = make<DroppedKey>({
    decode: (cursor) => Effect.fail(parseError(cursor, "an ALTER TABLE action")),
    encode: () => encodeError("ALTER TABLE … DROP CONSTRAINT is not supported yet"),
  });

  const dropPrimaryKey = member<DroppedPrimaryKey>(
    "DROP PRIMARY KEY",
    phrase("DROP PRIMARY KEY"),
    () => Effect.succeed({ _tag: "DropPrimaryKey" as const }),
    () => Effect.succeed("DROP PRIMARY KEY"),
  );

  const renameIndex = member<RenamedIndex>(
    "RENAME INDEX",
    anyOf(phrase("RENAME INDEX"), phrase("RENAME KEY")),
    (state) =>
      Effect.gen(function* () {
        const old = yield* need(state, names.identifier);
        yield* need(state, words.to);
        const target = yield* need(state, names.identifier);
        return { _tag: "RenameIndex" as const, name: old, target };
      }),
    (value) =>
      Effect.gen(function* () {
        return `RENAME INDEX ${yield* name(value.name)} TO ${yield* name(value.target)}`;
      }),
  );

  return located(
    "AlterTableAction",
    memberUnion<AlterTableAction>(
      {
        AddCheck: addElement,
        AddColumn: definition("AddColumn", "ADD"),
        AddForeignKey: addElement,
        AddIndex: addElement,
        AddPrimaryKey: addElement,
        ChangeColumn: change,
        DefaultCharset: defaultCharset,
        DropCheck: dropKey("DropCheck", "DROP CHECK"),
        DropColumn: drop,
        DropConstraint: dropConstraint
          ? dropKey("DropConstraint", "DROP CONSTRAINT")
          : unreadDropConstraint,
        DropDefault: alterColumn,
        DropForeignKey: dropKey("DropForeignKey", "DROP FOREIGN KEY"),
        DropIndex: dropKey(
          "DropIndex",
          "DROP INDEX",
          anyOf(phrase("DROP INDEX"), phrase("DROP KEY")),
        ),
        DropPrimaryKey: dropPrimaryKey,
        ModifyColumn: definition("ModifyColumn", "MODIFY"),
        RenameColumn: rename,
        RenameIndex: renameIndex,
        SetDefault: alterColumn,
      } as unknown as Readonly<Record<string, Codec<never>>>,
      "ALTER TABLE action",
    ),
  );
};

/** Builds `ALTER TABLE [db.]name action [, …]`; an action not read is named as not supported. */
export const alterTableRule = ({
  action,
  names,
  syntax,
}: {
  readonly action: Codec<AlterTableAction>;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}): Codec<AlterTable> => {
  const { comma, decodeTableName, phrase, word } = syntax;
  const head = phrase("ALTER TABLE");

  const decodeAction = (state: Reader): Effect.Effect<AlterTableAction, ParseError> =>
    Effect.gen(function* () {
      const found = yield* take(state, action);
      if (found !== undefined) {
        return found.value;
      }
      const start = (yield* syntax.trivia.decode(state.cursor)).next;
      const rest = reader(state.cursor);
      const first = yield* take(rest, word);
      if (first === undefined) {
        return yield* Effect.fail(parseError(start, "an ALTER TABLE action", true));
      }
      const second = yield* take(rest, word);
      const subject = [first.value, ...(second === undefined ? [] : [second.value])]
        .join(" ")
        .toUpperCase();
      return yield* Effect.fail(notSupportedYet(start, `ALTER TABLE … ${subject}`));
    });

  return located(
    "AlterTable",
    make<AlterTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, head)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER TABLE"));
          }
          const table = yield* decodeTableName(names, state);
          const actions = [yield* decodeAction(state)];
          while ((yield* take(state, comma)) !== undefined) {
            actions.push(yield* decodeAction(state));
          }
          return finish(state, { _tag: "AlterTable" as const, actions, table });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const table = yield* encodeTableName(names, value.table);
          const parts: string[] = [];
          for (const item of yield* nonEmpty(value.actions, "ALTER TABLE action")) {
            parts.push(yield* action.encode(item));
          }
          return `ALTER TABLE ${table} ${parts.join(", ")}`;
        }) as Effect.Effect<string, EncodeError>,
    }),
  );
};
