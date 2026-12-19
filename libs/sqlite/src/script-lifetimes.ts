import { space } from "@uncutsql/core";
import type { Lifetime, Space } from "@uncutsql/core";
import { uppercaseAscii } from "@uncutsql/core/utils";

export type { Lifetime };

// Names inside one document (ADR 0036 Decision 6). An object's lifetime runs from the statement
// that names it to the DROP or rename that ends it. Keys are read after the whole document is
// walked: only then is it known which lifetime reaches the end and so keeps the plain key.

/** SQLite compares identifiers with ASCII-only case folding, so keys fold the same way. */
export const keyOf = (...parts: string[]) => JSON.stringify(parts.map(uppercaseAscii));

/** A key or scope, known once the walk is over. */
export type Key = () => string;

/** A table, which keeps its columns across renames. */
export interface Table {
  /** The successive lifetimes of each column that a statement named, by folded name. */
  readonly columnLifetimes: Space<Lifetime>;
  readonly columns: Set<string>;
  /** The DROP TABLE that removed it. */
  droppedAt?: number;
  readonly id: number;
  /** Absent while the name is that of a table which the document does not declare. */
  lifetime?: Lifetime;
  /** The current name. */
  name: string;
  readonly namespace: string;
  readonly renamable: boolean;
}

/** A foreign-key parent token, which SQLite resolves by name at the end of the script. */
interface Parent {
  /** The statement that wrote the reference, the born of a lifetime it lazily creates. */
  readonly born: number;
  bound?: ParentKeys;
  /** The keys of the columns renamed since the token, which SQLite rewrote with the rename. */
  readonly columns: Map<string, Key>;
  readonly holder: Table;
  readonly name: string;
  /** The table that `bound` reads. */
  target?: Table;
}

export interface ParentKeys {
  readonly column: (name: string) => Key;
  /** The scope of the parent's columns. */
  readonly scope: Key;
  readonly table: Key;
}

/** The tables of a document as the walk over its statements builds them. */
export const lifetimes = (source: string) => {
  const live = new Map<string, Table>();
  let pending: Parent[] = [];
  const parents: Parent[] = [];
  let count = 0;
  let hash: string | undefined;

  /** Opaque and local to the document: two documents never share an ended lifetime's key. */
  const suffix = (id: number) => {
    if (hash === undefined) {
      let value = 2_166_136_261;
      for (let at = 0; at < source.length; at += 1) {
        value = Math.imul(value ^ source.charCodeAt(at), 16_777_619);
      }
      hash = (value >>> 0).toString(36);
    }
    return `#${hash}.${id}`;
  };
  const ended = (at: number | undefined, id: number) => (at === undefined ? "" : suffix(id));

  const tableKey = (table: Table, written: string): Key => {
    const { lifetime, namespace } = table;
    return lifetime === undefined
      ? () => keyOf(namespace, written)
      : () => keyOf(namespace, lifetime.name) + ended(lifetime.endedAt, lifetime.id);
  };
  const columnScope =
    (table: Table): Key =>
    () =>
      keyOf(table.namespace, table.name) + ended(table.droppedAt, table.id);
  const columnKey = (table: Table, column: string, born: number): Key => {
    // A column that another document declares keeps the key of the name written with it.
    if (table.lifetime === undefined && !table.columns.has(uppercaseAscii(column))) {
      const key = keyOf(table.namespace, table.name, column);
      return () => key;
    }
    const lifetime = columnLifetime(table, column, born);
    return () =>
      keyOf(table.namespace, table.name, column) +
      (lifetime.endedAt === undefined ? ended(table.droppedAt, table.id) : suffix(lifetime.id));
  };
  const columnLifetime = (table: Table, column: string, born: number): Lifetime =>
    table.columnLifetimes.live(column) ??
    table.columnLifetimes.add(column, { born, id: (count += 1), name: column });

  const at = (namespace: string, name: string) => live.get(keyOf(namespace, name));

  /** The table that `name` denotes; unqualified, `temp` then `main` first, as SQLite searches. */
  const find = (name: string, schema: string | undefined) => {
    if (schema !== undefined) {
      return at(schema, name);
    }
    const folded = uppercaseAscii(name);
    return (
      at("temp", name) ??
      at("main", name) ??
      [...live.values()].find((table) => uppercaseAscii(table.name) === folded)
    );
  };

  const table = (namespace: string, name: string, renamable: boolean): Table => {
    const created: Table = {
      columnLifetimes: space<Lifetime>(uppercaseAscii),
      columns: new Set(),
      id: (count += 1),
      name,
      namespace,
      renamable,
    };
    live.set(keyOf(namespace, name), created);
    return created;
  };

  /** CREATE TABLE. A second CREATE of a live name declares into the same lifetime. */
  const create = (namespace: string, name: string, renamable: boolean, born: number) => {
    const found = at(namespace, name) ?? table(namespace, name, renamable);
    found.lifetime ??= { born, id: (count += 1), name };
    return found;
  };

  /** A table that another document declares, once this one adds to it. */
  const external = (namespace: string, name: string, renamable: boolean) =>
    at(namespace, name) ?? table(namespace, name, renamable);

  /** Binds the pending parents that `matches` to the table that holds their name now. */
  const settle = (matches: (parent: Parent) => Table | undefined | null) => {
    pending = pending.filter((parent) => {
      const target = matches(parent);
      if (target === null) {
        return true;
      }
      if (target !== undefined) {
        parent.target = target;
        parent.bound = {
          column: (name) => columnKey(target, name, parent.born),
          scope: columnScope(target),
          table: tableKey(target, parent.name),
        };
      }
      return false;
    });
  };

  /** The keys of a foreign key of `holder` that names `name` as its parent. */
  const parent = (holder: Table, name: string, born: number): ParentKeys => {
    const entry: Parent = { born, columns: new Map(), holder, name };
    pending.push(entry);
    parents.push(entry);
    // The binding may happen later, so every key reads it when it is resolved.
    return {
      column: (column) => () =>
        entry.columns.get(uppercaseAscii(column))?.() ??
        entry.bound?.column(column)() ??
        keyOf(holder.namespace, name, column),
      scope: () => entry.bound?.scope() ?? keyOf(holder.namespace, name),
      table: () => entry.bound?.table() ?? keyOf(holder.namespace, name),
    };
  };

  const drop = (dropped: Table, statement: number) => {
    // A dropped holder's foreign keys are never checked at the end: they keep what they name now.
    settle((entry) => (entry.holder === dropped ? at(dropped.namespace, entry.name) : null));
    dropped.droppedAt = statement;
    if (dropped.lifetime !== undefined) {
      dropped.lifetime.endedAt = statement;
    }
    live.delete(keyOf(dropped.namespace, dropped.name));
  };

  /**
   * RENAME TO. `source` is absent for a table that another document declares. SQLite rewrites
   * the foreign keys that name the old name, so their tokens keep the lifetime that ends here.
   */
  const rename = (
    source: Table | undefined,
    namespace: string,
    from: string,
    to: string,
    renamable: boolean,
    statement: number,
  ) => {
    const folded = uppercaseAscii(from);
    const schema = uppercaseAscii(namespace);
    settle((entry) =>
      uppercaseAscii(entry.name) === folded && uppercaseAscii(entry.holder.namespace) === schema
        ? source
        : null,
    );
    const renamed = source ?? table(namespace, from, renamable);
    if (renamed.lifetime !== undefined) {
      renamed.lifetime.endedAt = statement;
    }
    live.delete(keyOf(namespace, renamed.name));
    renamed.name = to;
    renamed.lifetime = { born: statement, id: (count += 1), name: to };
    live.set(keyOf(namespace, to), renamed);
    return renamed;
  };

  /**
   * RENAME COLUMN and DROP COLUMN: ends the lifetime of `from` and returns its key. The
   * foreign-key tokens that named it keep that key.
   */
  const endColumn = (renamed: Table, from: string, statement: number): Key => {
    const key = columnKey(renamed, from, statement);
    const folded = uppercaseAscii(from);
    for (const entry of parents) {
      const names =
        entry.target === undefined
          ? keyOf(entry.holder.namespace, entry.name) === keyOf(renamed.namespace, renamed.name)
          : entry.target === renamed;
      if (names && !entry.columns.has(folded)) {
        entry.columns.set(folded, key);
      }
    }
    // Ending the running lifetime hides the folded name from `live`; a later naming adds a new one.
    columnLifetime(renamed, from, statement).endedAt = statement;
    renamed.columns.delete(folded);
    return key;
  };

  return {
    at,
    columnKey,
    columnLifetime,
    columnScope,
    create,
    drop,
    endColumn,
    external,
    find,
    parent,
    rename,
    suffix,
    tableKey,
  };
};
