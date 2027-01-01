/**
 * The cost preview of a migration file (ADR 0049 Decision 7): words the cost items and row writes
 * its data flows state, as shapes and never numbers. Reads only data flows, never SQL text.
 */
import { label, statementGroups } from "./data-flow.ts";
import type { CostItem, DataFlow, StatementFlow } from "./data-flow.ts";
import { tableKey } from "./model.ts";
import type { TableIdentity } from "./model.ts";

export interface CostLine {
  readonly document?: number;
  /** 0-based, as in the flow; statement numbers inside `text` are 1-based. */
  readonly statement: number;
  readonly text: string;
}

type Lock = Extract<CostItem, { readonly _tag: "Lock" }>;

/** One table across its renames; a name dropped and created again is another one. */
interface Relation {
  readonly created: boolean;
}

/** What one statement locks and writes, resolved to relations. */
interface Effects {
  /** Without a relation: the database. Locks on tables the file created are left out. */
  readonly locks: ReadonlyMap<Lock, Relation | undefined>;
  readonly writes: "every table" | ReadonlySet<Relation>;
}

const database = "the database";

const writtenTables = (flow: StatementFlow): "every table" | readonly TableIdentity[] => {
  const rewritten = (flow.costs ?? []).flatMap((item) =>
    item._tag === "Rewrite" ? [item.table] : [],
  );
  if (flow._tag === "StructureFlow" || flow.guard) {
    return rewritten;
  }
  if (flow.sideWrites === "every table") {
    return "every table";
  }
  const others = [...rewritten, ...flow.sideWrites];
  if (flow.write === "none") {
    return others;
  }
  // A truncate of several tables has no target and lists them as its sources.
  const targets = flow.target ? [flow.target] : flow.write === "truncate" ? flow.rows.sources : [];
  return targets.length === 0 ? "every table" : [...targets, ...others];
};

/** The effects of each statement. */
const effectsOf = (groups: readonly (readonly StatementFlow[])[]): readonly Effects[] => {
  const relations = new Map<string, Relation>();
  const relation = (table: TableIdentity) => {
    const key = tableKey(table);
    const found = relations.get(key) ?? { created: false };
    relations.set(key, found);
    return found;
  };
  const effectOf = (flow: StatementFlow): Effects => {
    const steps = flow._tag === "StructureFlow" ? flow.steps : [];
    const creates = new Set(
      steps.flatMap((step) => (step._tag === "TableCreated" ? [tableKey(step.table)] : [])),
    );
    // Names are those at the statement, so they resolve before its steps apply.
    const locks = new Map<Lock, Relation | undefined>();
    for (const item of flow.costs ?? []) {
      if (item._tag !== "Lock") {
        continue;
      }
      if (!item.table) {
        locks.set(item, undefined);
      } else if (!creates.has(tableKey(item.table)) && !relation(item.table).created) {
        locks.set(item, relation(item.table));
      }
    }
    const written = writtenTables(flow);
    const writes = written === "every table" ? written : new Set(written.map(relation));
    for (const step of steps) {
      if (step._tag === "TableCreated") {
        relations.set(tableKey(step.table), { created: true });
      } else if (step._tag === "TableRenamed") {
        const renamed = relation(step.from);
        relations.delete(tableKey(step.from));
        relations.set(tableKey(step.to), renamed);
      } else if (step._tag === "TableDropped") {
        relations.delete(tableKey(step.table));
      }
    }
    return { locks, writes };
  };
  return groups.map((group) => {
    const found = group.map(effectOf);
    return {
      locks: new Map(found.flatMap(({ locks }) => [...locks])),
      writes: found.some(({ writes }) => writes === "every table")
        ? "every table"
        : new Set(found.flatMap(({ writes }) => [...(writes as ReadonlySet<Relation>)])),
    };
  });
};

/**
 * The lock to report per relation (or the database): the first one taken at the strongest `blocks`.
 * A lock held for its statement is not reported here; each statement taking it is reported instead.
 */
const reportedLocks = (effects: readonly Effects[]) => {
  const reported = new Map<Relation | typeof database, { readonly at: number; lock: Lock }>();
  for (const [at, { locks }] of effects.entries()) {
    for (const [lock, relation] of locks) {
      if (lock.held === "statement") {
        continue;
      }
      const key = relation ?? database;
      const found = reported.get(key)?.lock;
      if (!found || (found.blocks === "writes" && lock.blocks === "reads and writes")) {
        reported.set(key, { at, lock });
      }
    }
  }
  return reported;
};

const conjunction = new Intl.ListFormat("en-GB", { type: "conjunction" });

const lockedName = (lock: Lock) => (lock.table ? label(lock.table) : database);

const statementLockText = (lock: Lock) =>
  `${lock.mode} lock: ${lock.blocks} of ${lockedName(lock)} wait until the statement ends`;

const lockText = (
  lock: Lock,
  relation: Relation | undefined,
  later: readonly { readonly effects: Effects; readonly statement: number }[],
) => {
  const writers = [
    ...new Set(
      later.flatMap(({ effects: { writes }, statement }) =>
        writes === "every table" || (relation ? writes.has(relation) : writes.size > 0)
          ? [String(statement + 1)]
          : [],
      ),
    ),
  ];
  const through = writers.length
    ? `, through statement${writers.length > 1 ? "s" : ""} ${conjunction.format(writers)}`
    : "";
  return `${lock.mode} lock: ${lock.blocks} of ${lockedName(lock)} wait until commit${through}`;
};

const scanReasons: Record<Extract<CostItem, { readonly _tag: "Scan" }>["reason"], string> = {
  check: "a CHECK constraint",
  "foreign key": "a foreign key",
  guard: "a guard",
  "not null": "NOT NULL",
  unique: "uniqueness",
};

const itemText = (item: Exclude<CostItem, Lock>) => {
  switch (item._tag) {
    case "Rewrite": {
      return `rewrites every row of ${label(item.table)} and rebuilds its indexes`;
    }
    case "Scan": {
      return `scans ${label(item.table)} to check ${scanReasons[item.reason]}`;
    }
    case "IndexBuild": {
      return `builds index ${item.index} on ${label(item.table)}`;
    }
    case "TriggersFire": {
      const triggers = `trigger${item.triggers.length > 1 ? "s" : ""}`;
      return `fires ${triggers} ${conjunction.format(item.triggers)} on ${label(item.table)}`;
    }
  }
};

/** The rows a data statement may write; `undefined` when another line or none says it. */
const rowsText = (flow: DataFlow): string | undefined => {
  const { rows, target, write } = flow;
  if (flow.guard || write === "none" || flow.costs?.some((item) => item._tag === "Rewrite")) {
    return undefined;
  }
  const name = target ? label(target) : "any table";
  switch (write) {
    case "insert": {
      const from = rows.sources.length
        ? ` from ${conjunction.format(rows.sources.map((source) => label(source)))}`
        : "";
      return `may insert rows into ${name}${from}`;
    }
    case "truncate": {
      const emptied =
        target || !rows.sources.length
          ? name
          : conjunction.format(rows.sources.map((source) => label(source)));
      return `may delete every row of ${emptied}`;
    }
    case "update":
    case "delete": {
      switch (rows.shape._tag) {
        case "Total": {
          return `may ${write} every row of ${name}`;
        }
        case "Filtered": {
          return `may ${write} the rows of ${name} matching its condition`;
        }
        case "MayMultiply":
        case "Opaque": {
          return `may ${write} an unmodeled selection of rows of ${name}`;
        }
      }
    }
  }
};

/**
 * The preview lines of the flows of one file, in statement order. A lock held until commit is
 * reported once per table or database, and not for a table the file created: no other session sees
 * it before commit. A lock held for its statement is reported at each statement that takes it, with
 * the same exception for a table the file created. `notes` are lines the checks found, placed after
 * the other lines of their statement.
 */
export const costPreview = (
  flows: readonly StatementFlow[],
  notes: readonly CostLine[] = [],
): readonly CostLine[] => {
  const groups = statementGroups(flows);
  const effects = effectsOf(groups);
  const reported = reportedLocks(effects);
  const later = groups.map((group, index) => ({
    effects: effects[index]!,
    statement: group[0]!.statement,
  }));
  const lines = groups.flatMap((group, index) => {
    const rows = group.flatMap((flow) => {
      const text = flow._tag === "DataFlow" ? rowsText(flow) : undefined;
      return text === undefined ? [] : [text];
    });
    const itemsOf = (flow: StatementFlow) =>
      (flow.costs ?? []).flatMap((item) => {
        if (item._tag !== "Lock") {
          return [itemText(item)];
        }
        if (item.held === "statement") {
          return effects[index]!.locks.has(item) ? [statementLockText(item)] : [];
        }
        // A lock left out resolves to no relation, and is not the database's.
        const relation = effects[index]!.locks.get(item);
        const found = reported.get(relation ?? database);
        return found?.at === index && found.lock === item
          ? [lockText(item, relation, later.slice(index + 1))]
          : [];
      });
    // What several flows of the statement cost alike is said once.
    const items = group
      .map(itemsOf)
      .reduce<string[]>((all, own) => [...all, ...own.filter((text) => !all.includes(text))], []);
    const { document, statement } = group[0]!;
    return [...new Set(rows), ...items].map((text) => ({
      ...(document === undefined ? {} : { document }),
      statement,
      text,
    }));
  });
  return [...lines, ...notes].toSorted(
    (a, b) => (a.document ?? 0) - (b.document ?? 0) || a.statement - b.statement,
  );
};
