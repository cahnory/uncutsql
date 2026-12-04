import type { CreateTrigger } from "./codecs/create-trigger.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { CreateTable } from "./create-table.ts";
import { foldIdentifier } from "./schema-identity.ts";

/** A name that a declaration reads and SQLite resolves when it is used (ADR 0036, H1). */
export interface NameReference {
  /** `relation` is a table or view; `table` is a foreign-key parent. */
  readonly kind: "index" | "relation" | "table";
  /** Folded. */
  readonly name: string;
  /** Folded; absent when the statement does not qualify the name. */
  readonly schema?: string;
}

type Node = Readonly<Record<string, unknown>>;

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null;

const reference = (kind: NameReference["kind"], name: string, schema?: unknown): NameReference => ({
  kind,
  name: foldIdentifier(name),
  ...(typeof schema === "string" ? { schema: foldIdentifier(schema) } : {}),
});

/**
 * Walks a query or expression tree for named table sources, `IN table` and `INDEXED BY`. The
 * walk reads shapes, not tags, so the expression forms of a derived grammar are covered. A name
 * of an enclosing WITH clause is not a reference; table-valued functions are not either.
 */
const walk = (value: unknown, local: ReadonlySet<string>, found: NameReference[]): void => {
  if (Array.isArray(value)) {
    for (const item of value) {
      walk(item, local, found);
    }
    return;
  }
  if (!isNode(value)) {
    return;
  }
  const clause = value["with"] as { readonly expressions: readonly { name: string }[] } | undefined;
  const names = clause
    ? new Set([...local, ...clause.expressions.map((item) => foldIdentifier(item.name))])
    : local;
  const target = value["table"];
  if (isNode(target) && typeof target["name"] === "string" && value["arguments"] === undefined) {
    const schema = target["schema"];
    if (schema !== undefined || !names.has(foldIdentifier(target["name"]))) {
      found.push(reference("relation", target["name"], schema));
      const hint = value["indexHint"];
      if (isNode(hint) && typeof hint["name"] === "string") {
        found.push(reference("index", hint["name"], schema));
      }
    }
  }
  for (const item of Object.values(value)) {
    walk(item, names, found);
  }
};

export const viewReferences = (view: CreateView): readonly NameReference[] => {
  const found: NameReference[] = [];
  walk(view.query, new Set(), found);
  return found;
};

export const triggerReferences = (trigger: CreateTrigger): readonly NameReference[] => {
  const found: NameReference[] = [];
  walk(trigger.when, new Set(), found);
  for (const action of trigger.actions) {
    if (action._tag !== "TriggerSelect") {
      found.push(reference("relation", action.value.table));
    }
    walk(action.value, new Set(), found);
  }
  return found;
};

/** The foreign-key parents of a table, which are in its own schema. */
export const foreignKeyParents = (table: CreateTable): readonly string[] =>
  [...table.columns.flatMap((column) => column.constraints), ...table.tableConstraints].flatMap(
    (constraint) => {
      const parent = (constraint as { readonly references?: { readonly table?: unknown } })
        .references?.table;
      return typeof parent === "string" ? [parent] : [];
    },
  );
