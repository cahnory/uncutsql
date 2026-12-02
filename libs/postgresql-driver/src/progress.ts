// The resumption rule of ADR 0030 Decision 5: a pure comparison of the state recorded at the
// commit of a migration's transaction with the live state, given the indexes its steps name.
import type { DatabaseSchema } from "@uncutsql/core";

import type { CatalogFingerprint } from "./catalog.ts";

/** A canonical model and catalog fingerprint, as recorded in a progress row. */
export interface ProgressState {
  readonly fingerprint: CatalogFingerprint;
  readonly snapshot: DatabaseSchema;
}

/** A schema-qualified name. */
export interface ObjectName {
  readonly name: string;
  readonly schema: string;
}

/**
 * The index a step names (ADR 0030 Decision 4). A comment's `comment` is its decoded text, `null`
 * for none (`IS NULL` or `''`), or undefined when the literal is not a standard string.
 */
export type StepTarget =
  | {
      readonly index: ObjectName;
      readonly kind: "create";
      readonly table: ObjectName;
    }
  | { readonly index: ObjectName; readonly kind: "drop" }
  | {
      readonly comment: string | null | undefined;
      readonly index: ObjectName;
      readonly kind: "comment";
    };

/**
 * - `differs`: refuse, listing `entries`.
 * - `resume`: run the steps after `from`, once `dropInvalid` (the invalid index left by step
 *   `from + 1`) is dropped. `from` is `done + 1` when the progress update of step `done + 1` was
 *   lost.
 */
export type Resumption =
  | { readonly entries: readonly string[]; readonly kind: "differs" }
  | {
      readonly dropInvalid?: ObjectName;
      readonly from: number;
      readonly kind: "resume";
    };

const same = (left: ObjectName, right: ObjectName) =>
  left.name === right.name && left.schema === right.schema;

/** The invalid index that resumption handles: the target of a create or drop step `done + 1`. */
export const exemptIndexes = (
  steps: readonly StepTarget[],
  done: number,
): readonly ObjectName[] => {
  const next = steps[done];
  return next === undefined || next.kind === "comment" ? [] : [next.index];
};

/** JSON with sorted object keys and without undefined members, for structural equality. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, member: unknown) =>
    member !== null && typeof member === "object" && !Array.isArray(member)
      ? Object.fromEntries(
          Object.entries(member).toSorted(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : member,
  );

type Snapshot = Readonly<Record<string, unknown>>;

/** The model without the indexes `names`; an emptied index list is removed, as inspection does. */
const stripModel = (model: DatabaseSchema, names: readonly ObjectName[]): Snapshot => ({
  ...model,
  tables: model.tables.map(({ indexes, ...table }) => {
    const schema = table.identity.schema ?? "public";
    const kept = (indexes ?? []).filter(
      (index) => !names.some((name) => same(name, { name: index.name, schema })),
    );
    return kept.length ? { ...table, indexes: kept } : table;
  }),
});

const fingerprintRow = (
  entry: string,
  row: Readonly<Record<string, unknown>>,
  names: readonly ObjectName[],
): boolean => {
  const named = (name: unknown) =>
    names.some((index) => index.schema === row["schema"] && index.name === name);
  switch (entry) {
    case "indexes":
      return named(row["name"]);
    case "relations":
      return row["kind"] === "i" && named(row["name"]);
    case "comments":
      return row["kind"] === "index" && named(row["name"]);
    default:
      return false;
  }
};

/** The fingerprint without the rows of the indexes `names` and of their comments. */
const stripFingerprint = (
  fingerprint: CatalogFingerprint,
  names: readonly ObjectName[],
): Snapshot =>
  Object.fromEntries(
    Object.entries(fingerprint).map(([entry, rows]) => [
      entry,
      (rows as readonly Readonly<Record<string, unknown>>[]).filter(
        (row) => !fingerprintRow(entry, row, names),
      ),
    ]),
  );

const identityKey = (item: unknown): string => {
  const { identity, name } = item as {
    readonly identity?: { readonly name: string; readonly schema?: string };
    readonly name?: string;
  };
  return identity === undefined ? String(name) : `${identity.schema ?? "public"}.${identity.name}`;
};

/** The differing members of two stripped models: `table s.n` and `view s.n`, or the member. */
const modelDifferences = (recorded: Snapshot, live: Snapshot): string[] =>
  [...new Set([...Object.keys(recorded), ...Object.keys(live)])].flatMap((member) => {
    const [left, right] = [recorded[member], live[member]];
    if (stable(left) === stable(right)) {
      return [];
    }
    if (member !== "tables" && member !== "views") {
      return [member];
    }
    const byKey = (items: unknown) =>
      new Map(((items ?? []) as readonly unknown[]).map((item) => [identityKey(item), item]));
    const [before, after] = [byKey(left), byKey(right)];
    return [...new Set([...before.keys(), ...after.keys()])]
      .filter((key) => stable(before.get(key)) !== stable(after.get(key)))
      .map((key) => `${member === "tables" ? "table" : "view"} ${key}`);
  });

const hasIndex = (
  live: ProgressState,
  index: ObjectName,
  table?: ObjectName,
): Readonly<Record<string, unknown>> | undefined =>
  live.fingerprint.indexes.find(
    (row) =>
      row["schema"] === index.schema &&
      row["name"] === index.name &&
      (table === undefined || (table.schema === index.schema && row["table"] === table.name)),
  );

const liveComment = (live: ProgressState, index: ObjectName): string | null => {
  const row = live.fingerprint.comments.find(
    (comment) =>
      comment["kind"] === "index" &&
      comment["schema"] === index.schema &&
      comment["name"] === index.name,
  );
  return typeof row?.["comment"] === "string" ? row["comment"] : null;
};

/**
 * Decides how an unfinished migration resumes after `done` of its `steps` (ADR 0030 Decision 5,
 * steps 2 to 4). The live state must equal the recorded one except for the indexes, and their
 * comments, of steps 1 to `done + 1`. Step `done + 1` then:
 *
 * - `CREATE`: an invalid index of its name is dropped and the step runs again; a valid one on its
 *   table is its effect, so the step is recorded without running;
 * - `DROP`: an absent index is its effect; an invalid or valid one is dropped by running it again;
 * - `COMMENT ON`: the same live comment is its effect.
 *
 * `invalid` lists the invalid indexes of the managed scope; inspection refuses those other than
 * {@link exemptIndexes}.
 */
export const resumption = (
  recorded: ProgressState,
  live: ProgressState,
  steps: readonly StepTarget[],
  done: number,
  invalid: readonly ObjectName[],
): Resumption => {
  const names = steps.slice(0, done + 1).map((step) => step.index);
  const entries = [
    ...modelDifferences(stripModel(recorded.snapshot, names), stripModel(live.snapshot, names)),
    ...modelDifferences(
      stripFingerprint(recorded.fingerprint, names),
      stripFingerprint(live.fingerprint, names),
    ).map((entry) => `catalog ${entry}`),
  ];
  if (entries.length) {
    return { entries: [...new Set(entries)].toSorted(), kind: "differs" };
  }
  const next = steps[done];
  if (next === undefined) {
    return { from: done, kind: "resume" };
  }
  const isInvalid = invalid.some((index) => same(index, next.index));
  switch (next.kind) {
    case "create":
      if (isInvalid) {
        return { dropInvalid: next.index, from: done, kind: "resume" };
      }
      return {
        from: hasIndex(live, next.index, next.table) ? done + 1 : done,
        kind: "resume",
      };
    case "drop":
      return {
        from: isInvalid || hasIndex(live, next.index) ? done : done + 1,
        kind: "resume",
      };
    case "comment":
      return {
        from:
          next.comment !== undefined && liveComment(live, next.index) === next.comment
            ? done + 1
            : done,
        kind: "resume",
      };
  }
};

/** ADR 0010 Decision 3's refusal when the live state differs beyond the resumed step. */
export const differsMessage = (
  id: number,
  stopped: { readonly committed: number; readonly total: number },
  entries: readonly string[],
  down = false,
): string => {
  const subject = down ? `The rollback of migration ${id}` : `Migration ${id}`;
  const remedy = `Restore those objects, then run ${down ? "down" : "apply"} again.`;
  const { committed, total } = stopped;
  return committed < total
    ? `${subject} stopped after statement ${committed} of ${total}, and the database differs from the recorded state beyond statement ${committed + 1}: ${entries.join(", ")}. ${remedy}`
    : `${subject} stopped after its last statement (${total} of ${total}), and the database differs from the recorded state: ${entries.join(", ")}. ${remedy}`;
};
