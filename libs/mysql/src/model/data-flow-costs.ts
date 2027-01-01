// What a structural statement costs (ADR 0049 Decision 7, ADR 0065 Decision 7 item 4): the table
// copies and rebuilds, index builds and scans it runs, and the lock that blocks writes while it
// does. How MySQL 8.4 runs each action is measured on the pinned server
// (`tests/native/online-ddl.ts`).
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  CostItem,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import type { AlterTable, AlterTableAction, ColumnPosition } from "../codecs/alter-table.ts";
import type { CreateIndex } from "../codecs/create-index.ts";
import type { ColumnAttribute, ColumnDefinition } from "../codecs/create-table/types.ts";
import { indexModel, keyPartColumns } from "./constraints.ts";
import type { DataType } from "./data-type.ts";
import { relationIdentity } from "./identity.ts";
import { supportIndexes } from "./indexes.ts";
import { foldKey } from "./names.ts";

type LockClause = "NONE" | "SHARED";

/** How the server runs one thing an action does. */
interface Effect {
  /** An in-place add or drop of a virtual column runs with it. */
  readonly besideVirtual?: boolean;
  /** `undefined`: the server copies the table. */
  readonly inplace: { readonly lock: LockClause; readonly rebuild: boolean } | undefined;
  readonly instant: boolean;
  /** It renames a column: no virtual column is added or dropped beside it. */
  readonly renames?: boolean;
  /** It adds a column that rows store. */
  readonly storedAdd?: boolean;
  /** It adds or drops a column that is stored in no row: a virtual one, or a functional key's. */
  readonly virtual?: "add" | "drop";
  /** It adds a virtual column before a column the table already has. */
  readonly virtualNotLast?: boolean;
}

const copy: Effect = { inplace: undefined, instant: false };

/** `INSTANT`, and what the in-place form does when another action rules `INSTANT` out. */
const instant = (rebuild: boolean): Effect => ({
  inplace: { lock: "NONE", rebuild },
  instant: true,
});

const inplace = (rebuild: boolean, lock: LockClause = "NONE"): Effect => ({
  inplace: { lock, rebuild },
  instant: false,
});

const find = (column: DatabaseColumn, kind: string) =>
  column.constraints.find((item) => item.kind === kind);

const storageOf = (column: DatabaseColumn) => find(column, "Generated")?.properties["storage"];

const isVirtual = (column: DatabaseColumn) => storageOf(column) === "VIRTUAL";

const primaryParts = (table: DatabaseTable): readonly string[] =>
  keyPartColumns(
    (table.constraints.find((item) => item.kind === "PrimaryKey")?.properties["parts"] ??
      []) as readonly SchemaValue[],
  );

/** The secondary indexes of a table, the generated ones of its foreign keys included. */
const secondaryIndexes = (table: DatabaseTable): readonly DatabaseIndex[] => [
  ...(table.indexes ?? []),
  ...supportIndexes(table),
];

/** Whether a key of the table is on the column. */
const isKeyed = (table: DatabaseTable, key: string): boolean =>
  primaryParts(table).includes(key) ||
  secondaryIndexes(table).some((index) => keyPartColumns(index.terms).includes(key));

const isFunctional = (terms: readonly SchemaValue[]): boolean =>
  keyPartColumns(terms).length < terms.length;

/** An index build. A functional key part is a virtual column that the statement adds. */
const addedIndex = (index: DatabaseIndex, virtualColumns: ReadonlySet<string>): Effect => {
  const functional = isFunctional(index.terms);
  const onVirtual =
    functional || keyPartColumns(index.terms).some((key) => virtualColumns.has(key));
  return {
    ...inplace(false, onVirtual ? "SHARED" : "NONE"),
    besideVirtual: !index.unique,
    ...(functional ? { virtual: "add" as const } : {}),
  };
};

const droppedIndex = (index: DatabaseIndex | undefined): Effect => ({
  ...inplace(false),
  besideVirtual: index?.unique !== true,
  ...(index && isFunctional(index.terms) ? { virtual: "drop" as const } : {}),
});

const renamed: Effect = { ...instant(false), renames: true };

/** The bytes a character takes at most; an undeclared charset counts as the widest. */
const bytesPerCharacter: Readonly<Record<string, number>> = {
  ascii: 1,
  latin1: 1,
  utf8mb3: 3,
  utf8mb4: 4,
};

/** The bytes a `SET` of `count` members takes, or an `ENUM` of them. */
const memberBytes = (name: "enum" | "set", count: number): number => {
  if (name === "enum") {
    return count > 255 ? 2 : 1;
  }
  const bytes = Math.ceil(count / 8);
  return bytes > 4 ? 8 : bytes;
};

/** A string that grows keeps the size of its length prefix: one byte up to 255, else two. */
const keepsLengthPrefix = (before: number, after: number): boolean =>
  after >= before && before > 255 === after > 255;

interface Typed {
  readonly charset?: string;
  readonly collation?: string;
  readonly length?: number;
  readonly name: string;
  readonly unsigned?: true;
  readonly values?: readonly string[];
}

/** A change of a column's type. */
const typeChangeEffect = (from: DataType, to: DataType, keyed: boolean): Effect => {
  if (schemaValueEqual(from as unknown as SchemaValue, to as unknown as SchemaValue)) {
    return instant(false);
  }
  const before = from as Typed;
  const after = to as Typed;
  // BOOLEAN is TINYINT(1).
  const names = [before.name, after.name].toSorted().join();
  if (names === "boolean,tinyint") {
    return before.unsigned || after.unsigned ? copy : instant(false);
  }
  if (before.name !== after.name) {
    return copy;
  }
  const sameCharset = before.charset === after.charset;
  // utf8mb3 text is utf8mb4 text already.
  if (!sameCharset && !(before.charset === "utf8mb3" && after.charset === "utf8mb4")) {
    return copy;
  }
  const bytes = (type: Typed) => type.length! * (bytesPerCharacter[type.charset ?? ""] ?? 4);
  const recollated = !sameCharset || before.collation !== after.collation;
  switch (before.name) {
    case "enum":
    case "set": {
      const name = before.name;
      const appended = before.values!.every((value, at) => after.values![at] === value);
      return appended &&
        memberBytes(name, before.values!.length) === memberBytes(name, after.values!.length)
        ? instant(false)
        : copy;
    }
    case "char":
    case "varchar": {
      const grows = before.name === "varchar" || before.length === after.length;
      return grows && !(recollated && keyed) && keepsLengthPrefix(bytes(before), bytes(after))
        ? inplace(false)
        : copy;
    }
    case "tinytext":
    case "text":
    case "mediumtext":
    case "longtext":
      return keyed ? copy : inplace(false);
    case "varbinary":
      return keepsLengthPrefix(before.length!, after.length!) ? inplace(false) : copy;
    default:
      return copy;
  }
};

interface Change {
  readonly actions: readonly AlterTableAction[];
  readonly after: DatabaseTable;
  readonly before: DatabaseTable;
}

const attributesOf = (column: ColumnDefinition): readonly ColumnAttribute[] => column.attributes;

const declares = (column: ColumnDefinition, tag: ColumnAttribute["_tag"]) =>
  attributesOf(column).some((attribute) => attribute._tag === tag);

const addsPrimaryKey = ({ actions }: Change): boolean =>
  actions.some(
    (action) =>
      action._tag === "AddPrimaryKey" ||
      ((action._tag === "AddColumn" ||
        action._tag === "ModifyColumn" ||
        action._tag === "ChangeColumn") &&
        declares(action.column, "PrimaryKey")),
  );

/** The primary key is the table: dropping it copies the table unless another one takes its place. */
const droppedPrimaryKey = (change: Change): Effect =>
  addsPrimaryKey(change) ? inplace(true) : copy;

/** The keys and checks that the attributes of a column definition add. */
const attributeEffects = (column: ColumnDefinition): readonly Effect[] => [
  ...(declares(column, "Check") ? [copy] : []),
  ...(declares(column, "Unique") ? [inplace(false)] : []),
  ...(declares(column, "PrimaryKey") ? [inplace(true)] : []),
];

const addedColumn = (column: DatabaseColumn, { actions, after, before }: Change): Effect => {
  if (isVirtual(column)) {
    const added = new Set(
      actions.flatMap((action) =>
        action._tag === "AddColumn" ? [foldKey(action.column.name)] : [],
      ),
    );
    const following = after.columns.slice(after.columns.indexOf(column) + 1);
    return {
      ...instant(false),
      besideVirtual: true,
      virtual: "add",
      virtualNotLast: following.some(
        (item) => !added.has(item.key) && before.columns.some((old) => old.key === item.key),
      ),
    };
  }
  const expression = find(column, "Default")?.properties["expression"];
  if (storageOf(column) === "STORED" || expression !== undefined) {
    return { ...copy, storedAdd: true };
  }
  return {
    ...(find(column, "AutoIncrement") ? inplace(true, "SHARED") : instant(true)),
    storedAdd: true,
  };
};

const droppedColumn = (column: DatabaseColumn, change: Change): readonly Effect[] => {
  const { actions, before } = change;
  const virtual = isVirtual(column);
  const primary = primaryParts(before);
  const gone = new Set(
    actions.flatMap((action) => (action._tag === "DropColumn" ? [foldKey(action.column)] : [])),
  );
  // Dropping every column of the primary key drops it.
  const losesPrimaryKey = primary.includes(column.key) && primary.every((key) => gone.has(key));
  const keys = secondaryIndexes(before).filter((index) =>
    keyPartColumns(index.terms).includes(column.key),
  );
  const keyed = keys.length > 0 || primary.includes(column.key);
  const effect = keyed ? inplace(!virtual) : instant(!virtual);
  return [
    virtual
      ? { ...effect, besideVirtual: !keys.some((index) => index.unique), virtual: "drop" }
      : effect,
    ...(losesPrimaryKey ? [droppedPrimaryKey(change)] : []),
  ];
};

/** `MODIFY` or `CHANGE`. */
type Redefinition = Extract<AlterTableAction, { readonly column: ColumnDefinition }> & {
  readonly position?: ColumnPosition;
};

/** Whether `MODIFY` or `CHANGE` places the column somewhere else. */
const moves = (
  { position }: Redefinition,
  column: DatabaseColumn,
  before: DatabaseTable,
): boolean => {
  if (position === undefined) {
    return false;
  }
  const previous = before.columns[before.columns.indexOf(column) - 1]?.key;
  return "first" in position ? previous !== undefined : foldKey(position.after) !== previous;
};

const redefinedColumn = (
  action: Redefinition,
  origin: DatabaseColumn,
  column: DatabaseColumn,
  { before }: Change,
): readonly Effect[] => {
  const expression = (item: DatabaseColumn) =>
    (find(item, "Generated")?.properties["expression"] ?? null) as SchemaValue;
  const changed = (kind: string) => !find(origin, kind) !== !find(column, kind);
  const rewritten =
    changed("Generated") ||
    changed("AutoIncrement") ||
    !schemaValueEqual(expression(origin), expression(column));
  return [
    rewritten
      ? copy
      : typeChangeEffect(
          origin.dataType as unknown as DataType,
          column.dataType as unknown as DataType,
          isKeyed(before, origin.key),
        ),
    ...(changed("NotNull") ? [inplace(true)] : []),
    ...(moves(action, origin, before) ? [isVirtual(column) ? instant(false) : inplace(true)] : []),
    ...attributeEffects(action.column),
    ...(column.key === origin.key ? [] : [renamed]),
  ];
};

/**
 * What one action does, from the table before and after its statement. A refused statement
 * leaves the table as it was, so a column it names may be missing.
 */
const actionEffects = (action: AlterTableAction, change: Change): readonly Effect[] => {
  const { actions, after, before } = change;
  const columnIn = (table: DatabaseTable, name: string) =>
    table.columns.find((item) => item.key === foldKey(name));
  const indexIn = (name: string) =>
    before.indexes?.find((index) => foldKey(index.name) === foldKey(name));
  switch (action._tag) {
    case "AddColumn": {
      const column = columnIn(after, action.column.name);
      return column ? [addedColumn(column, change), ...attributeEffects(action.column)] : [];
    }
    case "DropColumn": {
      const column = columnIn(before, action.column);
      return column ? droppedColumn(column, change) : [];
    }
    case "ModifyColumn":
    case "ChangeColumn": {
      const origin = action._tag === "ChangeColumn" ? action.name : action.column.name;
      const was = columnIn(before, origin);
      const column = columnIn(after, action.column.name);
      return was && column ? redefinedColumn(action, was, column, change) : [];
    }
    case "RenameColumn":
      return [renamed];
    case "SetDefault":
    case "DropDefault":
    case "DropCheck":
      return [instant(false)];
    case "DefaultCharset":
    case "RenameIndex":
    case "DropForeignKey":
      return [inplace(false)];
    case "AddPrimaryKey":
      return [inplace(true)];
    case "DropPrimaryKey":
      return [droppedPrimaryKey(change)];
    case "AddIndex": {
      const virtualColumns = new Set(
        actions.flatMap((item) => {
          if (item._tag !== "AddColumn") {
            return [];
          }
          const column = columnIn(after, item.column.name);
          return column && isVirtual(column) ? [column.key] : [];
        }),
      );
      const { element } = action;
      return [
        addedIndex(
          indexModel("", element._tag === "Unique", element.keyParts, element.using),
          virtualColumns,
        ),
      ];
    }
    case "DropIndex":
      return [droppedIndex(indexIn(action.name))];
    // ADD CHECK and ADD FOREIGN KEY check the rows while the server copies them.
    default:
      return [copy];
  }
};

/** The one algorithm a statement runs with (ADR 0065 Decision 7, Precision i). */
const combined = (effects: readonly Effect[]): Effect => {
  const virtual = effects.some((effect) => effect.virtual !== undefined);
  const storedAdd = effects.some((effect) => effect.storedAdd === true);
  if (
    effects.some(
      (effect) =>
        effect.inplace === undefined ||
        (!storedAdd && effect.virtualNotLast === true) ||
        (virtual && effect.renames === true) ||
        (storedAdd && effect.virtual === "drop"),
    )
  ) {
    return copy;
  }
  if (effects.every((effect) => effect.instant)) {
    return instant(false);
  }
  if (virtual && !effects.every((effect) => effect.besideVirtual === true)) {
    return copy;
  }
  return inplace(
    effects.some((effect) => effect.inplace!.rebuild),
    effects.some((effect) => effect.inplace!.lock === "SHARED") ? "SHARED" : "NONE",
  );
};

/** The lock and rewrite, the builds of `added` and, without a rewrite, their uniqueness scans. */
const items = (
  table: TableIdentity,
  { inplace: found, instant: atOnce }: Effect,
  added: readonly DatabaseIndex[],
): readonly CostItem[] => {
  const rewrite = !atOnce && (found === undefined || found.rebuild);
  const blocks = !atOnce && (found === undefined || found.lock === "SHARED");
  return [
    ...(blocks ? [writeLock(table, "SHARED_NO_WRITE")] : []),
    ...(rewrite ? [{ _tag: "Rewrite", table } as const] : []),
    ...added.map((index) => ({ _tag: "IndexBuild", index: index.name, table }) as const),
    ...(rewrite || added.every((index) => !index.unique)
      ? []
      : [{ _tag: "Scan", reason: "unique", table } as const]),
  ];
};

/** Whether two indexes differ at most by name: same terms, uniqueness and index type. */
const sameShape = (left: DatabaseIndex, right: DatabaseIndex): boolean =>
  left.unique === right.unique &&
  schemaValueEqual(left.terms, right.terms) &&
  schemaValueEqual(left.options ?? {}, right.options ?? {});

/** The name an added key declares; the server derives one otherwise. */
const declaredName = ({
  element,
}: Extract<AlterTableAction, { readonly _tag: "AddIndex" }>): string | undefined =>
  element.name ?? (element._tag === "Unique" ? element.constraint : undefined);

/** The added keys that declare no name, as indexes without one. */
const unnamedKeys = (actions: readonly AlterTableAction[]): readonly DatabaseIndex[] =>
  actions.flatMap((action) => {
    switch (action._tag) {
      case "AddIndex": {
        const { element } = action;
        return declaredName(action) === undefined
          ? [indexModel("", element._tag === "Unique", element.keyParts, element.using)]
          : [];
      }
      case "AddColumn":
      case "ModifyColumn":
      case "ChangeColumn":
        return declares(action.column, "Unique")
          ? [indexModel("", true, [{ column: action.column.name }])]
          : [];
      default:
        return [];
    }
  });

/**
 * The secondary indexes the statement builds, named as `after` names them. An index the table
 * has, generated for a foreign key or not, is not built unless a new key takes its name.
 */
const builtIndexes = ({ actions, after, before }: Change): readonly DatabaseIndex[] => {
  const kept = new Set(secondaryIndexes(before).map((index) => foldKey(index.name)));
  for (const action of actions) {
    if (action._tag === "DropIndex") {
      kept.delete(foldKey(action.name));
    }
  }
  for (const action of actions) {
    if (action._tag === "RenameIndex" && kept.delete(foldKey(action.name))) {
      kept.add(foldKey(action.target));
    }
  }
  // A declared name is a new index: the server refuses one that is in use.
  const claimed = new Set(
    actions.flatMap((action) => {
      const name = action._tag === "AddIndex" ? declaredName(action) : undefined;
      return name === undefined ? [] : [foldKey(name)];
    }),
  );
  for (const name of claimed) {
    kept.delete(name);
  }
  // Each unnamed key is an index of its own shape. Without a new name left for it, it took the
  // name of the index it replaced, and it is the last of that shape.
  for (const key of unnamedKeys(actions)) {
    const alike = (after.indexes ?? []).filter((index) => sameShape(index, key));
    const found =
      alike.find((index) => !kept.has(foldKey(index.name)) && !claimed.has(foldKey(index.name))) ??
      alike.findLast((index) => kept.has(foldKey(index.name)));
    if (found) {
      kept.delete(foldKey(found.name));
      claimed.add(foldKey(found.name));
    }
  }
  const declared = (after.indexes ?? []).filter((index) => !kept.has(foldKey(index.name)));
  if (!actions.some((action) => action._tag === "AddForeignKey")) {
    return declared;
  }
  const had = new Set(supportIndexes(before).map((index) => foldKey(index.name)));
  return [...declared, ...supportIndexes(after).filter((index) => !had.has(foldKey(index.name)))];
};

/** The tables that the added foreign keys reference, the table itself aside. */
const referencedTables = (
  actions: readonly AlterTableAction[],
  table: TableIdentity,
): readonly TableIdentity[] => {
  const found = new Map(
    actions.flatMap((action) => {
      if (action._tag !== "AddForeignKey") {
        return [];
      }
      const { referencedDatabase, referencedTable } = action.element;
      const parent = relationIdentity(referencedDatabase, referencedTable);
      return [[tableKey(parent), parent] as const];
    }),
  );
  found.delete(tableKey(table));
  return [...found.values()];
};

/** A lock that blocks writes for as long as its statement runs. */
const writeLock = (table: TableIdentity, mode: string): CostItem => ({
  _tag: "Lock",
  blocks: "writes",
  held: "statement",
  mode,
  table,
});

/**
 * Reads `statement` against the table before it applies; the returned function gives its costs
 * from the table once it applied.
 */
export const structureCosts =
  (statement: AlterTable | CreateIndex, before: DatabaseTable) =>
  (after: DatabaseTable): readonly CostItem[] => {
    if (statement._tag === "CreateIndex") {
      const name = foldKey(statement.name);
      const added = (after.indexes ?? []).filter((index) => foldKey(index.name) === name);
      return items(
        before.identity,
        combined(added.map((index) => addedIndex(index, new Set()))),
        added,
      );
    }
    const change: Change = { actions: statement.actions, after, before };
    // Adding a foreign key also keeps writes off the table it references.
    return [
      ...referencedTables(statement.actions, before.identity).map((parent) =>
        writeLock(parent, "SHARED_READ_ONLY"),
      ),
      ...items(
        before.identity,
        combined(statement.actions.flatMap((action) => actionEffects(action, change))),
        builtIndexes(change),
      ),
    ];
  };
