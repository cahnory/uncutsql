// Names inside one document (ADR 0036 Decision 6). An object's lifetime runs from the statement
// that names it to the DROP or rename that ends it. Keys are read after the whole document is
// walked: only then is it known which lifetime reaches the end and so keeps the plain key.

/** Keys hold semantic names (folded when bare, verbatim when quoted), so core compares them exactly. */
export const keyOf = (...parts: string[]) => JSON.stringify(parts);

/** A key or scope, known once the walk is over. */
export type Key = () => string;

/** The time one name denotes an object; statements are counted by their index. */
export interface Lifetime {
  /** The statement that gave the name; negative for an object that another document declares. */
  readonly born: number;
  /** The DROP or rename that ended it; absent while it runs. */
  endedAt?: number;
  readonly id: number;
  readonly name: string;
}

/** The successive lifetimes of each name. */
export interface Space<A extends Lifetime> {
  readonly add: (key: string, lifetime: A) => A;
  /** The lifetime that a reference of `statement` names: the running one, else the next one. */
  readonly at: (key: string, statement: number) => A | undefined;
  /** Whether the name ever denotes an object. */
  readonly has: (key: string) => boolean;
  /** The lifetime running at the point the walk has reached. */
  readonly live: (key: string) => A | undefined;
}

const space = <A extends Lifetime>(): Space<A> => {
  const names = new Map<string, A[]>();
  return {
    add: (key, lifetime) => {
      names.set(key, [...(names.get(key) ?? []), lifetime]);
      return lifetime;
    },
    at: (key, statement) => {
      const found = names.get(key);
      return (
        found?.find(
          ({ born, endedAt }) =>
            born <= statement && (endedAt === undefined || endedAt > statement),
        ) ?? found?.find(({ born }) => born > statement)
      );
    },
    has: (key) => names.has(key),
    live: (key) => {
      const last = names.get(key)?.at(-1);
      return last?.endedAt === undefined ? last : undefined;
    },
  };
};

/** A table (or the relation that triggers name), which keeps its columns across renames. */
export interface Table {
  readonly columns: Space<Lifetime>;
  /** The statement that dropped it. */
  droppedAt?: number;
  readonly id: number;
  /** The current name. */
  name: string;
  readonly namespace: string;
  readonly triggers: Space<Lifetime>;
}

export interface TableName extends Lifetime {
  /** A table that another document declares, under the name it declares. */
  readonly external: boolean;
  readonly table: Table;
}

/** The lifetimes of the objects of a document as the walk over its statements builds them. */
export const lifetimes = (source: string) => {
  const tables = space<TableName>();
  /** The relations that triggers name and no table of the document holds: views and external ones. */
  const holders = new Map<string, Table>();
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

  const lifetime = (name: string, born: number): Lifetime => ({ born, id: (count += 1), name });

  /** The running lifetime of `key` in `names`, else a new one: a second CREATE adds to it. */
  const declare = (names: Space<Lifetime>, key: string, name: string, born: number) =>
    names.live(key) ?? names.add(key, lifetime(name, born));

  const end = (target: Lifetime, statement: number) => {
    target.endedAt = statement;
  };

  const newTable = (namespace: string, name: string): Table => ({
    columns: space(),
    id: (count += 1),
    name,
    namespace,
    triggers: space(),
  });

  const addName = (table: Table, born: number, external: boolean) =>
    tables.add(keyOf(table.namespace, table.name), {
      born,
      external,
      id: (count += 1),
      name: table.name,
      table,
    });

  /** CREATE TABLE. */
  const create = (namespace: string, name: string, statement: number) =>
    tables.live(keyOf(namespace, name)) ?? addName(newTable(namespace, name), statement, false);

  /** A table that another document declares, once this one changes it. */
  const external = (namespace: string, name: string) =>
    tables.live(keyOf(namespace, name)) ?? addName(newTable(namespace, name), -1, true);

  const drop = (target: TableName, statement: number) => {
    end(target, statement);
    target.table.droppedAt = statement;
  };

  const rename = (source: TableName, to: string, statement: number) => {
    end(source, statement);
    source.table.name = to;
    return addName(source.table, statement, false);
  };

  /** What holds the triggers of the relation `namespace.name` at `statement`. */
  const holder = (namespace: string, name: string, statement: number) => {
    const key = keyOf(namespace, name);
    const found = tables.at(key, statement)?.table ?? holders.get(key) ?? newTable(namespace, name);
    if (!tables.has(key)) {
      holders.set(key, found);
    }
    return found;
  };

  /** DROP VIEW ends the triggers of the view. */
  const dropHolder = (namespace: string, name: string, statement: number) => {
    const key = keyOf(namespace, name);
    const found = holders.get(key);
    if (found !== undefined) {
      found.droppedAt = statement;
      holders.delete(key);
    }
  };

  /** The key of the table written `namespace.name`, as the lifetime `found` names it. */
  const tableKey = (found: TableName | undefined, namespace: string, name: string): Key =>
    found === undefined || found.external
      ? () => keyOf(namespace, name)
      : () => keyOf(namespace, found.name) + ended(found.endedAt, found.id);

  /** The scope of a table's columns and triggers. */
  const tableScope =
    (table: Table): Key =>
    () =>
      keyOf(table.namespace, table.name) + ended(table.droppedAt, table.id);

  const columnKeyOf = (table: Table, column: Lifetime): Key => {
    return () =>
      keyOf(table.namespace, table.name, column.name) +
      ended(column.endedAt ?? table.droppedAt, column.id);
  };

  /** A column that the document does not declare keeps the key of the names written with it. */
  const columnKey = (
    found: TableName | undefined,
    namespace: string,
    name: string,
    column: string,
    statement: number,
  ): Key => {
    const declared = found?.table.columns.at(column, Math.max(statement, found.born));
    return declared === undefined
      ? () => keyOf(namespace, name, column)
      : columnKeyOf(found!.table, declared);
  };

  const triggerKeyOf = (table: Table, trigger: Lifetime): Key => {
    return () =>
      keyOf("pg_trigger", table.namespace, table.name, trigger.name) +
      ended(trigger.endedAt ?? table.droppedAt, trigger.id);
  };

  /** The key of the object `base` in `names`, as a reference of `statement` names it. */
  const namedKey = (names: Space<Lifetime>, base: string, statement: number): Key => {
    const found = names.at(base, statement);
    return found === undefined ? () => base : () => base + ended(found.endedAt, found.id);
  };

  return {
    columnKey,
    columnKeyOf,
    create,
    declare,
    drop,
    dropHolder,
    end,
    ended,
    extensions: space<Lifetime>(),
    external,
    functions: space<Lifetime>(),
    holder,
    namedKey,
    rename,
    suffix,
    tableKey,
    tables,
    tableScope,
    triggerKeyOf,
    types: space<Lifetime>(),
  };
};
