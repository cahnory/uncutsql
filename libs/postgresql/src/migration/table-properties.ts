import type { DatabaseTable, SchemaValue } from "@uncutsql/core";
import { schemaValueEqual } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterTablePropertyAction } from "../codecs/alter-table.ts";
import type { StorageParameter } from "../codecs/create-table/types.ts";
import { ownerOption } from "../model/identity.ts";
import {
  accessMethodOption,
  clusterOnOption,
  forceRowSecurityOption,
  parametersOption,
  replicaIdentityOption,
  rowSecurityOption,
  storageParameterOf,
  tablespaceOption,
  unloggedOption,
} from "../model/table-options.ts";
import type { AlterTableAction } from "./plan.ts";

/*
 * The `ALTER TABLE` actions of a changed table property (ADR 0056 Decision 2.4). They are split by
 * where they run: before the indexes are dropped, with the other storage changes, or once the
 * indexes they name exist.
 */

/** The changes of the properties of one table, in the slot each must run in. */
export interface PropertyChanges {
  /** After the indexes that are created: the properties that name an index. */
  readonly indexed: readonly AlterTablePropertyAction[];
  /** `SET LOGGED` or `SET UNLOGGED`, ordered across tables by the foreign keys. */
  readonly persistence?: "LOGGED" | "UNLOGGED";
  /** Before the indexes they name are dropped. */
  readonly released: readonly AlterTablePropertyAction[];
  /** The other changes, in any order. */
  readonly storage: readonly AlterTablePropertyAction[];
}

/** The key of a stored `name=value` parameter text, `toast.` prefix included. */
const parameterKey = (text: string): string => text.slice(0, text.indexOf("="));

/** Whether two property values are equal; an absent value equals only another absent one. */
const sameValue = (before: SchemaValue | undefined, after: SchemaValue | undefined): boolean =>
  before === undefined || after === undefined ? before === after : schemaValueEqual(before, after);

const texts = (value: SchemaValue | undefined): readonly string[] =>
  Array.isArray(value) ? value.map(String) : [];

/** The parameter a `RESET (…)` names. */
export const resetParameter = (key: string): StorageParameter =>
  key.startsWith("toast.")
    ? { name: key.slice("toast.".length), namespace: "toast" }
    : { name: key };

/** The index a clustering or replica identity property names. */
const indexNamed = (value: SchemaValue | undefined): string | undefined => {
  if (typeof value === "string" && value !== "full" && value !== "nothing") {
    return value;
  }
  const index = isRecord(value) ? value["index"] : undefined;
  return typeof index === "string" ? index : undefined;
};

/** The index a property action names. */
export const namedIndex = (action: AlterTableAction): string | undefined => {
  switch (action._tag) {
    case "ClusterOn":
      return action.index;
    case "ReplicaIdentity":
      return typeof action.identity === "object" ? action.identity.index : undefined;
    default:
      return undefined;
  }
};

/**
 * The actions that turn the properties of `before` into those of `after`. `gone` tells whether an
 * index of the before table is dropped by the migration (and so also forgets what it holds) and
 * `recreated` whether an index of the after table is created by it, whatever it was before.
 */
export const propertyChanges = (
  before: DatabaseTable["options"] | undefined,
  after: DatabaseTable["options"] | undefined,
  {
    gone,
    recreated,
  }: {
    readonly gone: (index: string) => boolean;
    readonly recreated: (index: string) => boolean;
  },
): PropertyChanges => {
  const storage: AlterTablePropertyAction[] = [];
  const released: AlterTablePropertyAction[] = [];
  const indexed: AlterTablePropertyAction[] = [];
  const unlogged = after?.[unloggedOption] === true;
  const persistence =
    (before?.[unloggedOption] === true) === unlogged
      ? undefined
      : unlogged
        ? ("UNLOGGED" as const)
        : ("LOGGED" as const);
  const method = after?.[accessMethodOption];
  if (!sameValue(before?.[accessMethodOption], method)) {
    storage.push({
      _tag: "SetAccessMethod",
      ...(typeof method === "string" ? { method } : {}),
    });
  }
  const oldParameters = new Map(texts(before?.[parametersOption]).map((t) => [parameterKey(t), t]));
  const newParameters = new Map(texts(after?.[parametersOption]).map((t) => [parameterKey(t), t]));
  const set = [...newParameters].filter(([key, text]) => oldParameters.get(key) !== text);
  if (set.length) {
    storage.push({
      _tag: "SetParameters",
      parameters: set.map(([, text]) => storageParameterOf(text)),
    });
  }
  const reset = [...oldParameters.keys()].filter((key) => !newParameters.has(key));
  if (reset.length) {
    storage.push({ _tag: "ResetParameters", parameters: reset.map(resetParameter) });
  }
  const tablespace = after?.[tablespaceOption];
  if (!sameValue(before?.[tablespaceOption], tablespace)) {
    storage.push({
      _tag: "SetTablespace",
      tablespace: typeof tablespace === "string" ? tablespace : "pg_default",
    });
  }
  const owner = after?.[ownerOption];
  if (!sameValue(before?.[ownerOption], owner)) {
    storage.push({ _tag: "OwnerTo", role: typeof owner === "string" ? owner : "CURRENT_USER" });
  }
  const secured = after?.[rowSecurityOption] === true;
  if ((before?.[rowSecurityOption] === true) !== secured) {
    storage.push({ _tag: "SetRowSecurity", enabled: secured });
  }
  const forced = after?.[forceRowSecurityOption] === true;
  if ((before?.[forceRowSecurityOption] === true) !== forced) {
    storage.push({ _tag: "SetForceRowSecurity", forced });
  }
  const properties: readonly {
    readonly key: string;
    readonly release: AlterTablePropertyAction;
    readonly set: (value: SchemaValue | undefined) => AlterTablePropertyAction;
  }[] = [
    {
      key: replicaIdentityOption,
      release: { _tag: "ReplicaIdentity", identity: "DEFAULT" },
      set: (value) => {
        const index = indexNamed(value);
        return {
          _tag: "ReplicaIdentity",
          identity:
            index !== undefined
              ? { index }
              : value === "full"
                ? "FULL"
                : value === "nothing"
                  ? "NOTHING"
                  : "DEFAULT",
        };
      },
    },
    {
      key: clusterOnOption,
      release: { _tag: "SetWithoutCluster" },
      set: (value) => {
        const index = indexNamed(value);
        return index === undefined ? { _tag: "SetWithoutCluster" } : { _tag: "ClusterOn", index };
      },
    },
  ];
  for (const { key, release, set: write } of properties) {
    const old = indexNamed(before?.[key]);
    const next = indexNamed(after?.[key]);
    // Dropping an index forgets that it clusters or identifies the table's rows.
    const forgotten = old !== undefined && gone(old);
    const named = next !== undefined;
    const rebuilt = named && recreated(next);
    if (sameValue(before?.[key], after?.[key]) && !(forgotten && rebuilt)) {
      continue;
    }
    if (forgotten && !rebuilt && !named) {
      // The old index goes: the new value does not need one.
      released.push(write(after?.[key]));
    } else if (named) {
      if (forgotten && old !== next) {
        released.push(release);
      }
      indexed.push(write(after?.[key]));
    } else {
      storage.push(write(after?.[key]));
    }
  }
  return { indexed, released, ...(persistence === undefined ? {} : { persistence }), storage };
};
