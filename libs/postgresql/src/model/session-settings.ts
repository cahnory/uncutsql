// The value of each setting replay models or tracks before each statement (ADR 0075 Decisions 5.3
// and 5.4, planner decision S3 of PGS-03). It depends only on the statements before it in its
// document. `tests/native/session-settings.ts` compares it with the engine.
import type { Statement } from "../codecs/schema.ts";
import { statementLocation } from "../documents.ts";
import { tableMethodProblem } from "./access-methods.ts";
import type { AccessMethodScope } from "./access-methods.ts";
import { builtinSettingParameters } from "./builtin-catalog.ts";
import { declaresUnlistedExtension } from "./extensions/declarations.ts";
import { isDiscardAll, settingEffects } from "./setting-changes.ts";
import type { SettingChange } from "./setting-changes.ts";
import { parameterValue, settingStartValues, splitList } from "./setting-values.ts";
import { resolveTablespaces, tablespaceKind } from "./tablespaces.ts";
import type { TablespaceScope } from "./tablespaces.ts";
import { writtenTextSearchName } from "./text-search-uses.ts";
import { textSearchSource } from "./text-search.ts";
import type { TextSearchScope } from "./text-search.ts";
import { transactionsOf } from "./transactions.ts";
import type { TransactionPosition } from "./transactions.ts";
import type { ReplicationRole } from "./trigger-states.ts";

/** One change a statement makes to a state, for the session or for the transaction only. */
export interface LayerChange<State> {
  readonly apply: (state: State) => State;
  readonly local: boolean;
}

/**
 * The state each statement sees, of a session value with a `LOCAL` override (PostgreSQL's GUC
 * stack): `SET` writes both, `SET LOCAL` the override and only in an open transaction. `COMMIT` and
 * `PREPARE TRANSACTION` drop the override, `AND CHAIN` included; `ROLLBACK` and `ROLLBACK TO` give
 * back the values saved at their target; `RELEASE` keeps them. Each document starts with `start`.
 */
export const layeredStates = <State>(
  statements: readonly Statement[],
  transactions: readonly TransactionPosition[],
  start: State,
  changesOf: (statement: Statement) => readonly LayerChange<State>[],
): readonly State[] => {
  let document: number | undefined;
  // What lasts after the transaction, and what the statement sees.
  let session = start;
  let local = start;
  /** The two values after each start and savepoint that a rollback restores. */
  const saved = new Map<number, { readonly local: State; readonly session: State }>();
  return statements.map((statement, index) => {
    const found = statementLocation(statements, index).document ?? 0;
    if (found !== document) {
      document = found;
      session = start;
      local = start;
    }
    const seen = local;
    const transaction = transactions[index]!;
    if (statement._tag === "Commit" || statement._tag === "PrepareTransaction") {
      local = session;
    } else if (statement._tag === "Rollback") {
      if (transaction.target !== undefined) {
        ({ local, session } = saved.get(transaction.target)!);
      }
    } else if (!(transaction.open && isDiscardAll(statement))) {
      for (const change of changesOf(statement)) {
        if (!change.local) {
          // Each of the two values has its own `LOCAL` override.
          session = change.apply(session);
          local = change.apply(local);
        } else if (transaction.open) {
          local = change.apply(local);
        }
      }
    }
    if (transaction.saved) {
      saved.set(index, { local, session });
    }
    return seen;
  });
};

/**
 * The settings that differ from their start value, by name; `null` is a value not known
 * statically.
 */
export type SettingValues = ReadonlyMap<string, string | null>;

/** `session_replication_role` of `values`; `undefined` for its start value, `origin`. */
export const replicationRoleOf = (values: SettingValues): ReplicationRole | undefined =>
  (values.get("session_replication_role") ?? undefined) as ReplicationRole | undefined;

export interface SessionSettings {
  /** The values the statement at `position` sees. */
  readonly at: (position: number) => SettingValues;
  /** Every setting that differs where the statement at `position` or an earlier one is. */
  readonly changedBy: (position: number) => ReadonlySet<string>;
}

const startValues: SettingValues = new Map();

const noNames: ReadonlySet<string> = new Set();

const unchanged: SessionSettings = { at: () => startValues, changedBy: () => noNames };

const applied = (values: SettingValues, { name, value }: SettingChange): SettingValues => {
  if (name === null) {
    return startValues;
  }
  const next = new Map(values);
  if (value === undefined) {
    next.delete(name);
    return next;
  }
  const start = settingStartValues.get(name)!;
  let normalized = value;
  if (value !== null) {
    const checked = parameterValue(
      name,
      builtinSettingParameters().get(name)!,
      value,
      values.get(name) ?? undefined,
    );
    normalized = "value" in checked ? checked.value : null;
  }
  if (normalized === start && normalized !== null) {
    next.delete(name);
  } else {
    next.set(name, normalized);
  }
  return next;
};

/** Whether `change` is of a setting replay models or tracks; `RESET ALL` is of all of them. */
const tracked = ({ name }: SettingChange): boolean => name === null || settingStartValues.has(name);

const layerChanges = (statement: Statement): readonly LayerChange<SettingValues>[] =>
  settingEffects(statement)
    .changes.filter(tracked)
    .map((change) => ({ apply: (values) => applied(values, change), local: change.local }));

/**
 * The value of each setting before each statement. A document that changes none shares one constant
 * and pays one scan.
 */
export const sessionSettingsOf = (
  statements: readonly Statement[],
  transactions?: readonly TransactionPosition[],
): SessionSettings => {
  if (!statements.some((statement) => settingEffects(statement).changes.some(tracked))) {
    return unchanged;
  }
  const states = layeredStates(
    statements,
    transactions ?? transactionsOf(statements),
    startValues,
    layerChanges,
  );
  let changed = noNames;
  const cumulated = states.map((values) => {
    if ([...values.keys()].some((name) => !changed.has(name))) {
      changed = new Set([...changed, ...values.keys()]);
    }
    return changed;
  });
  return { at: (position) => states[position]!, changedBy: (position) => cumulated[position]! };
};

/** The objects a setting can name where a statement runs. */
export interface SettingNameScope {
  readonly accessMethods: AccessMethodScope;
  /** The schemas an unqualified name is looked up in, in order; absent for the start path. */
  readonly schemas?: readonly string[] | undefined;
  readonly tablespaces: TablespaceScope;
  readonly textSearch: TextSearchScope;
}

export type SettingNames =
  | {
      /** The external tablespaces and the extensions the names resolved to, recorded as uses. */
      readonly extensions: readonly string[];
      readonly tablespaces: readonly string[];
    }
  | {
      readonly code: "IncompatibleChange" | "UndeclaredAccessMethod" | "UndeclaredTablespace";
      readonly message: string;
    };

const invalid = (name: string, value: string): string =>
  `invalid value for parameter "${name}": "${value}"`;

/**
 * Resolves the objects that the value of `change` names, as PostgreSQL's check hooks do at the
 * `SET`; a setting that names none resolves to nothing.
 */
export const settingNames = (
  { name, value }: SettingChange,
  scope: SettingNameScope,
): SettingNames => {
  const found: { extensions: string[]; tablespaces: string[] } = {
    extensions: [],
    tablespaces: [],
  };
  if (typeof value !== "string") {
    return found;
  }
  const tablespace = (written: string): boolean => {
    if (tablespaceKind(written, scope.tablespaces) === undefined) {
      return false;
    }
    // The setting accepts `pg_global`; a creation under it does not.
    const resolved = resolveTablespaces(
      [{ move: false, name: written, verb: "SET" }],
      scope.tablespaces,
    );
    if ("externals" in resolved) {
      found.tablespaces.push(...resolved.externals);
    }
    return true;
  };
  switch (name) {
    case "default_tablespace":
      return value === "" || tablespace(value)
        ? found
        : { code: "UndeclaredTablespace", message: invalid(name, value) };
    case "temp_tablespaces": {
      const missing = (splitList(value) ?? []).find((item) => item !== "" && !tablespace(item));
      return missing === undefined
        ? found
        : {
            code: "UndeclaredTablespace",
            message: `tablespace "${missing}" does not exist`,
          };
    }
    case "default_table_access_method": {
      const problem = tableMethodProblem(value, scope.accessMethods);
      if (problem === undefined) {
        return found;
      }
      return problem.code === "UndeclaredAccessMethod"
        ? { code: problem.code, message: invalid(name, value) }
        : { code: "IncompatibleChange", message: problem.message };
    }
    case "default_text_search_config": {
      const written = writtenTextSearchName(value);
      const schemas =
        written?.schema === undefined ? (scope.schemas ?? [undefined]) : [written.schema];
      for (const schema of written === undefined ? [] : schemas) {
        const source = textSearchSource(
          "configuration",
          { name: written!.name, ...(schema === undefined ? {} : { schema }) },
          scope.textSearch,
        );
        if (source !== undefined) {
          if (source.kind === "extension") {
            found.extensions.push(source.extension);
          }
          return found;
        }
      }
      return written !== undefined && declaresUnlistedExtension(scope.textSearch.extensions)
        ? found
        : { code: "IncompatibleChange", message: invalid(name, value) };
    }
    default:
      return found;
  }
};
