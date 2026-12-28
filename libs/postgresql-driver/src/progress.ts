// The resumption rule of ADR 0030 Decision 5 and ADR 0075 Decision 14.2: a pure comparison of the
// state recorded at the commit of a migration's transaction with the live state, given what its
// steps may change.
import type {
  Constraint,
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseView,
} from "@uncutsql/core";
import { compareCodePoints, isRecord, stableJson } from "@uncutsql/core/utils";
import { maintenanceReach, makeObjectName } from "@uncutsql/postgresql";
import type { Cluster, Reindex } from "@uncutsql/postgresql";

import type { CatalogFingerprint } from "./catalog.ts";
import { historySchema, historyTable, progressTable } from "./inspect.ts";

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
 * What a step names (ADR 0030 Decision 4 and planner decision Y1): an index, or the statement of a
 * maintenance step. A comment's `comment` is its text, `null` for `IS NULL`.
 * `vacuum` is `VACUUM` or `ANALYZE`.
 */
export type StepTarget =
  | {
      readonly index: ObjectName;
      readonly kind: "create";
      readonly table: ObjectName;
    }
  | { readonly index: ObjectName; readonly kind: "drop" }
  | {
      readonly comment: string | null;
      readonly index: ObjectName;
      readonly kind: "comment";
    }
  | { readonly kind: "vacuum" }
  | { readonly kind: "cluster"; readonly statement: Cluster }
  | { readonly kind: "reindex"; readonly statement: Reindex }
  | { readonly kind: "detach"; readonly parent: ObjectName; readonly partition: ObjectName };

/** What `pg_inherits` says of a partition and its parent (planner decision Y5). */
export type DetachState = "attached" | "detached" | "pending";

type Detach = Extract<StepTarget, { readonly kind: "detach" }>;

/**
 * - `differs`: refuse, listing `entries`.
 * - `resume`: run the steps after `from`, once `dropInvalid` (the invalid indexes left by step
 *   `from + 1`) are dropped. `from` is `done + 1` when the progress update of step `done + 1` was
 *   lost. With `finalize`, step `from + 1` left a pending detach, and finalizing it completes it.
 */
export type Resumption =
  | { readonly entries: readonly string[]; readonly kind: "differs" }
  | {
      readonly dropInvalid?: readonly ObjectName[];
      readonly finalize?: Detach;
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
  return next?.kind === "create" || next?.kind === "drop" ? [next.index] : [];
};

/** The partition that may be pending detach: that of a detach step `done + 1`. */
export const exemptPendingDetaches = (
  steps: readonly StepTarget[],
  done: number,
): readonly ObjectName[] => {
  const next = steps[done];
  return next?.kind === "detach" ? [next.partition] : [];
};

/** A name PostgreSQL gives an index of `REINDEX … CONCURRENTLY`, with its number when taken. */
const leftoverName = /_cc(?:new|old)[0-9]*$/;

/**
 * The relations whose invalid indexes, or those of their TOAST tables, step `k` of `steps` may have
 * left (planner decision Y4): none unless it is `REINDEX … CONCURRENTLY`. They are those it reaches
 * in `recorded`, plus the table of an index an earlier step creates, and the driver's own tables
 * where `SCHEMA` or `DATABASE` reaches them.
 */
export const leftoverRelations = (
  recorded: DatabaseSchema,
  steps: readonly StepTarget[],
  k: number,
): readonly ObjectName[] => {
  const step = steps[k];
  if (step?.kind !== "reindex" || step.statement.concurrently !== true) {
    return [];
  }
  const { kind, name, schema = "public" } = step.statement;
  const created =
    kind === "INDEX"
      ? steps
          .slice(0, k)
          .flatMap((earlier) =>
            earlier.kind === "create" && same(earlier.index, { name: name!, schema })
              ? [earlier.table]
              : [],
          )
      : [];
  const own =
    kind === "DATABASE" || (kind === "SCHEMA" && name === historySchema)
      ? [historyTable, progressTable].map((table) => ({ name: table, schema: historySchema }))
      : [];
  return [...maintenanceReach(recorded, step.statement).relations, ...created, ...own];
};

/**
 * The leftovers among `invalid`, the invalid indexes on {@link leftoverRelations} and their TOAST
 * tables: those with such a name that are not in the recorded state.
 */
export const leftoversOf = <T extends ObjectName>(
  recorded: ProgressState,
  invalid: readonly T[],
): readonly T[] =>
  invalid.filter(
    (index) =>
      leftoverName.test(index.name) &&
      !recorded.fingerprint.indexes.some(
        (row) => row["schema"] === index.schema && row["name"] === index.name,
      ),
  );

/** What the comparison of two states leaves out (planner decision Y3). */
interface Ignored {
  /** Relations whose clustering index may change. */
  readonly clustered: readonly ObjectName[];
  /** Constraints ignored whole, with their comments, as {@link memberKey}s. */
  readonly constraints: ReadonlySet<string>;
  /** Indexes ignored whole, with their comments. */
  readonly indexes: readonly ObjectName[];
  /** Indexes whose tablespace may change. */
  readonly moved: readonly ObjectName[];
  /** Tables whose marks of a partition may go, with the attachment of their indexes. */
  readonly released: readonly ObjectName[];
  /** Triggers ignored whole, with their comments, as {@link memberKey}s. */
  readonly triggers: ReadonlySet<string>;
}

/** A constraint or trigger of a table. */
const memberKey = (schema: unknown, table: unknown, name: unknown): string =>
  JSON.stringify([schema ?? "public", table, name]);

const tableName = ({ identity }: DatabaseTable): ObjectName => ({
  name: identity.name,
  schema: identity.schema ?? "public",
});

const findTable = (model: DatabaseSchema, name: ObjectName) =>
  model.tables.find((table) => same(tableName(table), name));

/** The parent a partition is attached to in the model. */
const parentOf = (table: DatabaseTable | undefined): ObjectName | undefined => {
  const link = table?.options?.["postgresql:partitionOf"];
  return isRecord(link)
    ? { name: String(link["name"]), schema: String(link["schema"]) }
    : undefined;
};

/** Whether `model` has the partition of `step` attached to its parent. */
const attachedIn = (model: DatabaseSchema, step: Detach): boolean => {
  const parent = parentOf(findTable(model, step.partition));
  return parent !== undefined && same(parent, step.parent);
};

/** `partition` and the partitions below it. */
const partitionTree = (model: DatabaseSchema, partition: ObjectName): readonly DatabaseTable[] => {
  const tree = model.tables.filter((table) => same(tableName(table), partition));
  // Grows while it is walked.
  for (const member of tree) {
    tree.push(
      ...model.tables.filter((table) => {
        const parent = parentOf(table);
        return parent !== undefined && same(parent, tableName(member));
      }),
    );
  }
  return tree;
};

const constraintKey = (table: DatabaseTable, constraint: Constraint) =>
  memberKey(table.identity.schema, table.identity.name, constraint.properties["name"]);

const references = (constraint: Constraint, name: ObjectName): boolean =>
  constraint.kind === "ForeignKey" &&
  constraint.properties["table"] === name.name &&
  (constraint.properties["schema"] ?? "public") === name.schema;

/** The constraints per referenced partition of `tree` on the tables that reference `parent`. */
const referencingClones = (
  model: DatabaseSchema,
  tree: readonly DatabaseTable[],
  parent: ObjectName,
): readonly string[] =>
  model.tables.flatMap((table) =>
    table.constraints
      .filter(
        (clone) =>
          typeof clone.properties["inherited"] === "number" &&
          tree.some((member) => references(clone, tableName(member))) &&
          table.constraints.some(
            (key) =>
              references(key, parent) &&
              stableJson(key.properties["columns"]) === stableJson(clone.properties["columns"]),
          ),
      )
      .map((clone) => constraintKey(table, clone)),
  );

/** The row triggers the tables of `tree` take from `parent`. */
const clonedTriggers = (
  model: DatabaseSchema,
  tree: readonly DatabaseTable[],
  parent: ObjectName,
): readonly string[] => {
  const triggers = model.triggers ?? [];
  const on = ({ target }: DatabaseTrigger, name: ObjectName) =>
    target.name === name.name && (target.schema ?? "public") === name.schema;
  const names = new Set(triggers.filter((trigger) => on(trigger, parent)).map(({ name }) => name));
  return triggers
    .filter(
      (trigger) => names.has(trigger.name) && tree.some((table) => on(trigger, tableName(table))),
    )
    .map(({ name, target }) => memberKey(target.schema, target.name, name));
};

/**
 * The `CHECK`s that `CONCURRENTLY` leaves on the tables of `tree`, its root first. Their name is
 * chosen among the new checks of the root: the one name PostgreSQL derives for the root, when there
 * is exactly one. Its checks on the tables of `tree` are returned; any other new check is compared,
 * or ignored by the detach step that adds it (a nested partition's own check).
 */
const leftChecks = (live: DatabaseSchema, tree: readonly DatabaseTable[]): readonly string[] => {
  const [root] = tree;
  if (root === undefined) {
    return [];
  }
  const added = tree.map((table) => {
    const known = new Set(table.constraints.map((item) => item.properties["name"]));
    return (findTable(live, tableName(table))?.constraints ?? [])
      .filter((item) => item.kind === "Check" && !known.has(item.properties["name"]))
      .map((item) => ({ key: constraintKey(table, item), name: String(item.properties["name"]) }));
  });
  const derived = (name: string) => {
    const label = `check${/[0-9]*$/.exec(name)![0]}`;
    return [undefined, ...root.columns.map((column) => column.name)].some(
      (column) => makeObjectName(root.name, column, label) === name,
    );
  };
  const candidates = added[0]!.filter((item) => derived(item.name));
  const [chosen, ...others] = candidates;
  if (chosen === undefined || others.length > 0) {
    return [];
  }
  return added
    .flat()
    .filter((item) => item.name === chosen.name)
    .map((item) => item.key);
};

/**
 * What `steps` may change; a `CLUSTER` or `REINDEX` reaches what it does in `recorded`. A detach
 * among them is done, except that the last one is as `last` says: pending, it has left only its
 * `CHECK`, and attached, nothing.
 */
const ignoredBy = (
  recorded: DatabaseSchema,
  live: DatabaseSchema,
  steps: readonly StepTarget[],
  last: DetachState = "detached",
): Ignored => {
  const clustered: ObjectName[] = [];
  const indexes: ObjectName[] = [];
  const moved: ObjectName[] = [];
  const released: ObjectName[] = [];
  const constraints = new Set<string>();
  const triggers = new Set<string>();
  for (const [k, step] of steps.entries()) {
    const state = k === steps.length - 1 ? last : "detached";
    if (step.kind === "detach" && state !== "attached" && attachedIn(recorded, step)) {
      const tree = partitionTree(recorded, step.partition);
      leftChecks(live, tree).forEach((key) => constraints.add(key));
      if (state === "detached") {
        released.push(step.partition);
        referencingClones(recorded, tree, step.parent).forEach((key) => constraints.add(key));
        clonedTriggers(recorded, tree, step.parent).forEach((key) => triggers.add(key));
      }
    }
    if (step.kind === "create" || step.kind === "drop" || step.kind === "comment") {
      indexes.push(step.index);
    } else if (step.kind === "cluster") {
      clustered.push(...maintenanceReach(recorded, step.statement).clustered);
    } else if (step.kind === "reindex" && step.statement.tablespace !== undefined) {
      moved.push(...maintenanceReach(recorded, step.statement).reindexed);
    }
  }
  return { clustered, constraints, indexes, moved, released, triggers };
};

type Snapshot = Readonly<Record<string, unknown>>;

const includes = (names: readonly ObjectName[], name: string, schema: string): boolean =>
  names.some((item) => same(item, { name, schema }));

/** `item` without the option `key`; emptied options are removed, as inspection does. */
export const withoutOption = <T extends DatabaseIndex | DatabaseTable | DatabaseView>(
  item: T,
  key: string,
): T => {
  if (item.options?.[key] === undefined) {
    return item;
  }
  const { options, ...rest } = item;
  const { [key]: _, ...kept } = options!;
  return (Object.keys(kept).length ? { ...rest, options: kept } : rest) as T;
};

const stripIndex = (index: DatabaseIndex, schema: string, moved: readonly ObjectName[]) =>
  includes(moved, index.name, schema) ? withoutOption(index, "postgresql:tablespace") : index;

/** The constraint without the tablespace of its index, when that may change. */
const stripConstraint = (
  constraint: Constraint,
  schema: string,
  moved: readonly ObjectName[],
): Constraint => {
  const name = constraint.properties["name"];
  if (typeof name !== "string" || !includes(moved, name, schema)) {
    return constraint;
  }
  const { tablespace: _, ...properties } = constraint.properties;
  return { ...constraint, properties };
};

/** Without the marks of a constraint taken from a parent, and the name of such a `NOT NULL`. */
const withoutMarks = (constraint: Constraint): Constraint => {
  const { inherited, local: _, ...properties } = constraint.properties;
  if (constraint.kind !== "NotNull" || inherited === undefined) {
    return { ...constraint, properties };
  }
  const { name: _name, ...unnamed } = properties;
  return { ...constraint, properties: unnamed };
};

/** A partition as it compares with itself once detached. */
const release = (table: DatabaseTable): DatabaseTable => {
  const { options, ...rest } = withoutOption(table, "postgresql:partitionOf");
  return {
    ...rest,
    ...(options && Object.keys(options).length ? { options } : {}),
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.filter((item) => item.kind !== "Inherited").map(withoutMarks),
    })),
    constraints: table.constraints.map(withoutMarks),
    ...(table.indexes
      ? { indexes: table.indexes.map((index) => withoutOption(index, "postgresql:attachedTo")) }
      : {}),
  } as DatabaseTable;
};

const stripTable = (original: DatabaseTable, ignored: Ignored): DatabaseTable => {
  const schema = original.identity.schema ?? "public";
  const checked = {
    ...original,
    constraints: original.constraints.filter(
      (item) => !ignored.constraints.has(constraintKey(original, item)),
    ),
  };
  const table = includes(ignored.released, original.identity.name, schema)
    ? release(checked)
    : checked;
  const { indexes, ...rest } = includes(ignored.clustered, table.identity.name, schema)
    ? withoutOption(table, "postgresql:clusterOn")
    : table;
  const kept = (indexes ?? [])
    .filter((index) => !includes(ignored.indexes, index.name, schema))
    .map((index) => stripIndex(index, schema, ignored.moved));
  return {
    ...rest,
    ...(kept.length ? { indexes: kept } : {}),
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.map((item) => stripConstraint(item, schema, ignored.moved)),
    })),
    constraints: table.constraints.map((item) => stripConstraint(item, schema, ignored.moved)),
  };
};

/** A materialized view keeps its indexes in an option. */
const stripView = (view: DatabaseView, ignored: Ignored): DatabaseView => {
  const schema = view.identity.schema ?? "public";
  const stripped = includes(ignored.clustered, view.identity.name, schema)
    ? withoutOption(view, "postgresql:clusterOn")
    : view;
  const indexes = isRecord(view.options) ? view.options["postgresql:indexes"] : undefined;
  if (!Array.isArray(indexes)) {
    return stripped;
  }
  const kept = (indexes as unknown as readonly DatabaseIndex[])
    .filter((index) => !includes(ignored.indexes, index.name, schema))
    .map((index) => stripIndex(index, schema, ignored.moved));
  return kept.length
    ? {
        ...stripped,
        options: {
          ...stripped.options,
          "postgresql:indexes": kept as unknown as NonNullable<DatabaseView["options"]>[string],
        },
      }
    : withoutOption(stripped, "postgresql:indexes");
};

/** The model without what `ignored` holds; an emptied index list is removed, as inspection does. */
const stripModel = (model: DatabaseSchema, ignored: Ignored): Snapshot => ({
  ...model,
  tables: model.tables.map((table) => stripTable(table, ignored)),
  ...(model.triggers === undefined
    ? {}
    : {
        triggers: model.triggers.filter(
          ({ name, target }) => !ignored.triggers.has(memberKey(target.schema, target.name, name)),
        ),
      }),
  ...(model.views === undefined
    ? {}
    : { views: model.views.map((view) => stripView(view, ignored)) }),
});

type Row = Readonly<Record<string, unknown>>;

/** The row of `entry` as compared, or `undefined` when it is left out. */
const fingerprintRow = (entry: string, row: Row, ignored: Ignored): Row | undefined => {
  const reached = (names: readonly ObjectName[]) =>
    includes(names, row["name"] as string, row["schema"] as string);
  switch (entry) {
    case "indexes":
      if (reached(ignored.indexes)) {
        return undefined;
      }
      return reached(ignored.moved) ? { ...row, tablespace: null } : row;
    case "constraints":
      return ignored.constraints.has(memberKey(row["schema"], row["table"], row["name"]))
        ? undefined
        : row;
    case "triggers":
      return ignored.triggers.has(memberKey(row["schema"], row["table"], row["name"]))
        ? undefined
        : row;
    case "relations":
      return row["kind"] === "i" && reached(ignored.indexes) ? undefined : row;
    case "comments": {
      const member = memberKey(row["schema"], row["name"], row["sub"]);
      return (row["kind"] === "index" && reached(ignored.indexes)) ||
        (row["kind"] === "constraint" && ignored.constraints.has(member)) ||
        (row["kind"] === "trigger" && ignored.triggers.has(member))
        ? undefined
        : row;
    }
    case "views":
      return reached(ignored.clustered) ? { ...row, clustered: null } : row;
    default:
      return row;
  }
};

/** The fingerprint without what `ignored` holds. */
const stripFingerprint = (fingerprint: CatalogFingerprint, ignored: Ignored): Snapshot =>
  Object.fromEntries(
    Object.entries(fingerprint).map(([entry, rows]) => [
      entry,
      (rows as readonly Row[]).flatMap((row) => fingerprintRow(entry, row, ignored) ?? []),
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
    if (stableJson(left) === stableJson(right)) {
      return [];
    }
    if (member !== "tables" && member !== "views") {
      return [member];
    }
    const byKey = (items: unknown) =>
      new Map(((items ?? []) as readonly unknown[]).map((item) => [identityKey(item), item]));
    const [before, after] = [byKey(left), byKey(right)];
    return [...new Set([...before.keys(), ...after.keys()])]
      .filter((key) => stableJson(before.get(key)) !== stableJson(after.get(key)))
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
 * steps 2 to 4). The live state must equal the recorded one except for what steps 1 to
 * `done + 1` may change. Step `done + 1` then:
 *
 * - `CREATE`: an invalid index of its name is dropped and the step runs again; a valid one on its
 *   table is its effect, so the step is recorded without running;
 * - `DROP`: an absent index is its effect; an invalid or valid one is dropped by running it again;
 * - `COMMENT ON`: the same live comment is its effect;
 * - `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX`: nothing shows that it completed, so it runs again,
 *   after `leftovers` are dropped;
 * - `DETACH … CONCURRENTLY`: `detach` says whether it is done (recorded without running), pending
 *   (finalized) or not started (run again). Where the recorded state does not have the partition
 *   attached to that parent, it just runs.
 *
 * `invalid` lists the invalid indexes of the managed scope; inspection refuses those other than
 * {@link exemptIndexes} and `leftovers`, which the comparison ignores.
 */
export const resumption = (
  recorded: ProgressState,
  live: ProgressState,
  steps: readonly StepTarget[],
  done: number,
  invalid: readonly ObjectName[],
  leftovers: readonly ObjectName[] = [],
  detach?: DetachState,
): Resumption => {
  const stepped = ignoredBy(recorded.snapshot, live.snapshot, steps.slice(0, done + 1), detach);
  const ignored = { ...stepped, indexes: [...stepped.indexes, ...leftovers] };
  const entries = [
    ...modelDifferences(stripModel(recorded.snapshot, ignored), stripModel(live.snapshot, ignored)),
    ...modelDifferences(
      stripFingerprint(recorded.fingerprint, ignored),
      stripFingerprint(live.fingerprint, ignored),
    ).map((entry) => `catalog ${entry}`),
  ];
  if (entries.length) {
    return { entries: [...new Set(entries)].toSorted(compareCodePoints), kind: "differs" };
  }
  const next = steps[done];
  if (next === undefined) {
    return { from: done, kind: "resume" };
  }
  const isInvalid = (name: ObjectName) => invalid.some((index) => same(index, name));
  switch (next.kind) {
    case "vacuum":
    case "cluster":
      return { from: done, kind: "resume" };
    case "reindex":
      return {
        ...(leftovers.length ? { dropInvalid: leftovers } : {}),
        from: done,
        kind: "resume",
      };
    case "detach": {
      const state = attachedIn(recorded.snapshot, next) ? detach : "attached";
      return {
        ...(state === "pending" ? { finalize: next } : {}),
        from: state === "detached" ? done + 1 : done,
        kind: "resume",
      };
    }
    case "create":
      if (isInvalid(next.index)) {
        return { dropInvalid: [next.index], from: done, kind: "resume" };
      }
      return {
        from: hasIndex(live, next.index, next.table) ? done + 1 : done,
        kind: "resume",
      };
    case "drop":
      return {
        from: isInvalid(next.index) || hasIndex(live, next.index) ? done : done + 1,
        kind: "resume",
      };
    case "comment":
      return {
        from: liveComment(live, next.index) === next.comment ? done + 1 : done,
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
