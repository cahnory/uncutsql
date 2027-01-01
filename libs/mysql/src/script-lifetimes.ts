// Names inside one document (ADR 0036 Decision 6). An object's lifetime runs from the statement
// that names it to the DROP or rename that ends it. Keys are read after the whole document is
// walked: only then is it known which lifetime reaches the end and so keeps the plain key.
import { space, tableKey } from "@uncutsql/core";
import type { Lifetime, Space } from "@uncutsql/core";

import { relationIdentity } from "./model/identity.ts";
import { foldKey } from "./model/names.ts";

export type { Lifetime, Space };

/*
 * The keys of ADR 0009 Decisions 3 and 6. A relation key is `tableKey` of its `relationIdentity`:
 * the declared spelling, compared exactly, with the connection database unnamed — never `main`
 * or `public` — so it differs from every named database. A column key adds the column name
 * folded by `foldKey`, ASCII letters only, as MySQL compares column names case-insensitively.
 */

/** A key or scope, known once the walk is over. */
export type Key = () => string;

/** The key of the relation written `database.name`: its identity's exact spelling. */
export const relationKey = (database: string | undefined, name: string): string =>
  tableKey(relationIdentity(database, name));

/**
 * The scope key of a database — the namespace a table declaration is unique in (core: "a namespace
 * for a table"). A named database takes the shape of core's `namespaceKey` — `JSON.stringify` of
 * the absent catalog and the name, as `tableKey` writes identities — and the unnamed connection
 * database takes the `null` schema position `relationKey(undefined, name)` already writes, so it
 * differs from every named database and never invents `main`, `public` or any other qualifier.
 * This module tracks no database lifetimes, so the key carries no ended suffix.
 */
export const databaseScope = (database: string | undefined): string =>
  JSON.stringify([null, database ?? null]);

/** The key of a column of the relation written `database.name`: the relation parts, then the folded column. */
const columnNameKey = (database: string | undefined, name: string, column: string): string =>
  JSON.stringify([null, database ?? null, name, foldKey(column)]);

/** A written relation name: its database when qualified, else the connection database. */
export interface WrittenName {
  readonly database?: string | undefined;
  readonly name: string;
}

/** A table or view, which keeps its columns across renames. */
export interface Relation {
  /** The successive lifetimes of each column, by folded name. */
  readonly columns: Space<Lifetime>;
  /** The database that holds it now, undefined for the connection database; RENAME TABLE may move it. */
  database: string | undefined;
  /** The statement that dropped it. */
  droppedAt?: number;
  readonly id: number;
  /** The current name. */
  name: string;
}

/** The lifetime of one name of a relation. */
export interface RelationName extends Lifetime {
  /** A relation that another document declares, under the name it declares. */
  readonly external: boolean;
  readonly relation: Relation;
}

/** One `from TO to` pair of `RENAME TABLE`, as written. */
export interface RenamePair {
  readonly from: WrittenName;
  readonly to: WrittenName;
}

/** One applied pair of `RENAME TABLE`: the ended source lifetime and the running destination one. */
export interface AppliedRename {
  readonly created: RelationName;
  readonly source: RelationName;
}

/** The lifetimes of the relations of a document as the walk over its statements builds them. */
export const lifetimes = (source: string) => {
  /** The name lifetimes of every relation, by exact relation key. */
  const relations = space<RelationName>();
  /** Every name lifetime added, in order: DROP DATABASE reads them. */
  const declared: RelationName[] = [];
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

  /** DROP, CHANGE or RENAME COLUMN: ends the running lifetime of `column`, if the document has one. */
  const endColumn = (relation: Relation, column: string, statement: number) => {
    const found = relation.columns.live(column);
    if (found !== undefined) {
      end(found, statement);
    }
  };

  const newRelation = (database: string | undefined, name: string): Relation => ({
    columns: space<Lifetime>(foldKey),
    database,
    id: (count += 1),
    name,
  });

  const addName = (relation: Relation, born: number, external: boolean): RelationName => {
    const added: RelationName = {
      born,
      external,
      id: (count += 1),
      name: relation.name,
      relation,
    };
    relations.add(relationKey(relation.database, relation.name), added);
    declared.push(added);
    return added;
  };

  /** CREATE TABLE or CREATE VIEW. A second CREATE of a live name declares into the same lifetime. */
  const create = (database: string | undefined, name: string, statement: number) =>
    relations.live(relationKey(database, name)) ??
    addName(newRelation(database, name), statement, false);

  /** A relation that another document declares, once this one changes it. */
  const external = (database: string | undefined, name: string) =>
    relations.live(relationKey(database, name)) ?? addName(newRelation(database, name), -1, true);

  /** DROP TABLE or DROP VIEW: ends the name lifetime and the relation's column keys with it. */
  const drop = (target: RelationName, statement: number) => {
    end(target, statement);
    target.relation.droppedAt = statement;
  };

  /**
   * DROP DATABASE: ends the relations this document declares in the database, wherever a rename
   * has moved them. Another document's external relations stay live: managed statements never
   * mutate them.
   */
  const dropDatabase = (database: string, statement: number) => {
    for (const found of declared) {
      if (!found.external && found.endedAt === undefined && found.relation.database === database) {
        drop(found, statement);
      }
    }
  };

  /**
   * One RENAME TABLE pair, applied unconditionally. The relation and its column lifetimes
   * survive; the source name lifetime ends and the destination one begins at `statement`, under
   * the final name and database.
   */
  const rename = (source: RelationName, to: WrittenName, statement: number) => {
    end(source, statement);
    source.relation.database = to.database;
    source.relation.name = to.name;
    return addName(source.relation, statement, false);
  };

  /**
   * RENAME TABLE. Pairs apply left to right, so a swap through a third name works. When a pair
   * names a source that is not live or a destination that is, nothing changes and the result is
   * undefined; otherwise every pair applies and the result reads them in order.
   */
  const renameTable = (
    renames: readonly RenamePair[],
    statement: number,
  ): readonly AppliedRename[] | undefined => {
    // Plan against an overlay of the live names, so a pair sees the previous pairs' effect.
    const overlay = new Map<string, RelationName | null>();
    const liveAt = (key: string): RelationName | undefined => {
      if (!overlay.has(key)) {
        return relations.live(key);
      }
      return overlay.get(key) ?? undefined;
    };
    for (const { from, to } of renames) {
      const sourceKey = relationKey(from.database, from.name);
      const targetKey = relationKey(to.database, to.name);
      const found = liveAt(sourceKey);
      if (found === undefined || liveAt(targetKey) !== undefined) {
        return undefined;
      }
      overlay.set(sourceKey, null);
      overlay.set(targetKey, found);
    }
    // Commit left to right: each pair re-reads the live source the previous commits left.
    return renames.map(({ from, to }) => {
      const found = relations.live(relationKey(from.database, from.name))!;
      return { created: rename(found, to, statement), source: found };
    });
  };

  /** The key of the relation written `database.name`, as the lifetime `found` names it. */
  const relationKeyOf = (
    found: RelationName | undefined,
    database: string | undefined,
    name: string,
  ): Key =>
    found === undefined || found.external
      ? () => relationKey(database, name)
      : () => relationKey(database, found.name) + ended(found.endedAt, found.id);

  /**
   * The lifetime-aware key of a relation as a scope — the table key a column declaration is unique
   * in (core: "the table key for a column"): the relation's final name and database, suffixed when
   * the relation was dropped, so an ended relation's scope never collides with a later recreate's.
   */
  const relationScope =
    (relation: Relation): Key =>
    () =>
      relationKey(relation.database, relation.name) + ended(relation.droppedAt, relation.id);

  /** The scope of a relation's columns: its relationScope. */
  const columnScope = relationScope;

  /**
   * The scope of one column declaration, decided when the post-walk key is read: the relationScope
   * while the column's lifetime runs, and the relation key carrying the column's own ended suffix
   * once that lifetime ended, so an ended column declaration never sits in a live relation's
   * scope. The branch lives inside the closure because a statement after the declaration may end
   * the column (`names.end`).
   */
  const columnScopeOf = (relation: Relation, column: Lifetime): Key => {
    const running = relationScope(relation);
    return () =>
      column.endedAt === undefined
        ? running()
        : relationKey(relation.database, relation.name) + ended(column.endedAt, column.id);
  };

  const columnKeyOf = (relation: Relation, column: Lifetime): Key => {
    return () =>
      columnNameKey(relation.database, relation.name, column.name) +
      ended(column.endedAt ?? relation.droppedAt, column.id);
  };

  /** A column that the document does not declare keeps the key of the names written with it. */
  const columnKey = (
    found: RelationName | undefined,
    database: string | undefined,
    name: string,
    column: string,
    statement: number,
  ): Key => {
    const declared = found?.relation.columns.at(column, Math.max(statement, found.born));
    return declared === undefined
      ? () => columnNameKey(database, name, column)
      : columnKeyOf(found!.relation, declared);
  };

  return {
    columnKey,
    columnKeyOf,
    columnScope,
    columnScopeOf,
    create,
    declare,
    drop,
    dropDatabase,
    end,
    endColumn,
    ended,
    external,
    relationKeyOf,
    relations,
    relationScope,
    rename,
    renameTable,
    suffix,
  };
};
