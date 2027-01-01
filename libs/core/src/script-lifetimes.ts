// Names inside one document (ADR 0036 Decision 6). An object's lifetime runs from the statement
// that names it to the DROP or rename that ends it. Keys are read after the whole document is
// walked: only then is it known which lifetime reaches the end and so keeps the plain key.

/** Folds a raw lookup key to the key a space stores; the identity when keys compare exactly. */
export type KeyFold = (key: string) => string;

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

const identity: KeyFold = (key) => key;

/**
 * The successive lifetimes of each name (ADR 0065 Decision 2.1). `add`, `at`, `has` and `live`
 * all fold their raw lookup key with `fold`, which is the identity for keys that compare exactly,
 * as PostgreSQL's do, and a dialect folding such as SQLite's `uppercaseAscii` otherwise.
 */
export const space = <A extends Lifetime>(fold: KeyFold = identity): Space<A> => {
  const names = new Map<string, A[]>();
  return {
    add: (key, lifetime) => {
      const folded = fold(key);
      names.set(folded, [...(names.get(folded) ?? []), lifetime]);
      return lifetime;
    },
    at: (key, statement) => {
      const found = names.get(fold(key));
      return (
        found?.find(
          ({ born, endedAt }) =>
            born <= statement && (endedAt === undefined || endedAt > statement),
        ) ?? found?.find(({ born }) => born > statement)
      );
    },
    has: (key) => names.has(fold(key)),
    live: (key) => {
      const last = names.get(fold(key))?.at(-1);
      return last?.endedAt === undefined ? last : undefined;
    },
  };
};
