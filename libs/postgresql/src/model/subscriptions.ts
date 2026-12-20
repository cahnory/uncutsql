import type { DatabaseSubscription, SchemaValue } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import type { SubscriptionParameters } from "../codecs/subscription.ts";
import { ownerOption } from "./identity.ts";

/*
 * Subscriptions (ADR 0073 Decision 12). `definition` keys, defaults absent (Decision 2.2):
 * `postgresql:connection` and `postgresql:publications` (as written, in order), `postgresql:enabled`
 * (`false`: a `CREATE` leaves it on unless it does not connect), `postgresql:slotName` (a name other
 * than the subscription's own, or `null` for `NONE`), `postgresql:binary`, `postgresql:streaming`
 * (`off`, `on`: PostgreSQL 18 creates `parallel`), `postgresql:synchronousCommit` (not `off`), `postgresql:twoPhase`,
 * `postgresql:disableOnError`, `postgresql:passwordRequired` (`false`), `postgresql:runAsOwner`,
 * `postgresql:origin` (`none`), `postgresql:failover` and `postgresql:owner`. The creation options
 * `connect`, `create_slot` and `copy_data` are not stored; `REFRESH` and `SKIP` change no structure.
 * Subscriptions have no data-flow effect (a known limit, Decision 12.3).
 */

const connectionOption = "postgresql:connection";
const publicationsOption = "postgresql:publications";
const enabledOption = "postgresql:enabled";
const slotNameOption = "postgresql:slotName";
const binaryOption = "postgresql:binary";
const streamingOption = "postgresql:streaming";
const synchronousCommitOption = "postgresql:synchronousCommit";
const twoPhaseOption = "postgresql:twoPhase";
const disableOnErrorOption = "postgresql:disableOnError";
const passwordRequiredOption = "postgresql:passwordRequired";
const runAsOwnerOption = "postgresql:runAsOwner";
const originOption = "postgresql:origin";
const failoverOption = "postgresql:failover";

/** Why PostgreSQL refuses a statement, as the replay reports it. */
export interface SubscriptionRefusal {
  readonly code: string;
  readonly message: string;
}

/** A subscription as the replay holds it. */
export interface SubscriptionState {
  readonly binary: boolean;
  readonly connection: string;
  readonly disableOnError: boolean;
  readonly enabled: boolean;
  readonly failover: boolean;
  readonly origin: "any" | "none";
  readonly owner?: string;
  readonly passwordRequired: boolean;
  readonly publications: readonly string[];
  readonly runAsOwner: boolean;
  /** The slot name, already resolved: `null` for `NONE`. */
  readonly slotName: string | null;
  readonly streaming: "off" | "on" | "parallel";
  readonly synchronousCommit: string;
  readonly twoPhase: boolean;
}

type Outcome = { readonly refusal: SubscriptionRefusal } | { readonly state: SubscriptionState };

const refuse = (code: string, message: string): { readonly refusal: SubscriptionRefusal } => ({
  refusal: { code, message },
});

/** Subscriptions by name. */
export const bySubscription = (left: DatabaseSubscription, right: DatabaseSubscription): number =>
  compareCodePoints(left.name, right.name);

/** The values of the `synchronous_commit` GUC, which PostgreSQL tests the parameter against. */
const synchronousCommitValues: ReadonlyMap<string, string> = new Map([
  ["on", "on"],
  ["true", "on"],
  ["yes", "on"],
  ["1", "on"],
  ["off", "off"],
  ["false", "off"],
  ["no", "off"],
  ["0", "off"],
  ["local", "local"],
  ["remote_write", "remote_write"],
  ["remote_apply", "remote_apply"],
]);

/** The state a definition holds, or `undefined` for one this dialect does not write. */
export const subscriptionState = (
  name: string,
  definition: unknown,
): SubscriptionState | undefined => {
  if (!isRecord(definition)) {
    return undefined;
  }
  const connection = definition[connectionOption];
  const publications = definition[publicationsOption];
  const slot = definition[slotNameOption];
  const streaming = definition[streamingOption];
  const commit = definition[synchronousCommitOption];
  const origin = definition[originOption];
  const owner = definition[ownerOption];
  const flag = (key: string, only: boolean) =>
    definition[key] === undefined || definition[key] === only;
  if (
    typeof connection !== "string" ||
    !Array.isArray(publications) ||
    publications.length === 0 ||
    !publications.every((item) => typeof item === "string") ||
    (slot !== undefined && slot !== null && typeof slot !== "string") ||
    (streaming !== undefined && streaming !== "on" && streaming !== "off") ||
    (commit !== undefined &&
      (typeof commit !== "string" ||
        synchronousCommitValues.get(commit) !== commit ||
        commit === "off")) ||
    (origin !== undefined && origin !== "none") ||
    (owner !== undefined && typeof owner !== "string") ||
    !flag(enabledOption, false) ||
    !flag(binaryOption, true) ||
    !flag(twoPhaseOption, true) ||
    !flag(disableOnErrorOption, true) ||
    !flag(passwordRequiredOption, false) ||
    !flag(runAsOwnerOption, true) ||
    !flag(failoverOption, true)
  ) {
    return undefined;
  }
  return {
    binary: definition[binaryOption] === true,
    connection,
    disableOnError: definition[disableOnErrorOption] === true,
    enabled: definition[enabledOption] !== false,
    failover: definition[failoverOption] === true,
    origin: origin === "none" ? "none" : "any",
    ...(owner === undefined ? {} : { owner }),
    passwordRequired: definition[passwordRequiredOption] !== false,
    publications: publications as readonly string[],
    runAsOwner: definition[runAsOwnerOption] === true,
    slotName: slot === undefined ? name : slot,
    streaming: streaming === undefined ? "parallel" : streaming,
    synchronousCommit: commit === undefined ? "off" : commit,
    twoPhase: definition[twoPhaseOption] === true,
  };
};

/** The definition of `state` for the subscription `name`: defaults absent. */
export const subscriptionDefinition = (
  name: string,
  state: SubscriptionState,
): { readonly [key: string]: SchemaValue } => ({
  ...(state.binary ? { [binaryOption]: true } : {}),
  [connectionOption]: state.connection,
  ...(state.disableOnError ? { [disableOnErrorOption]: true } : {}),
  ...(state.enabled ? {} : { [enabledOption]: false }),
  ...(state.failover ? { [failoverOption]: true } : {}),
  ...(state.origin === "none" ? { [originOption]: "none" } : {}),
  ...(state.owner === undefined ? {} : { [ownerOption]: state.owner }),
  ...(state.passwordRequired ? {} : { [passwordRequiredOption]: false }),
  [publicationsOption]: [...state.publications],
  ...(state.runAsOwner ? { [runAsOwnerOption]: true } : {}),
  ...(state.slotName === name ? {} : { [slotNameOption]: state.slotName }),
  ...(state.streaming === "parallel" ? {} : { [streamingOption]: state.streaming }),
  ...(state.synchronousCommit === "off"
    ? {}
    : { [synchronousCommitOption]: state.synchronousCommit }),
  ...(state.twoPhase ? { [twoPhaseOption]: true } : {}),
});

/** PostgreSQL's checks of the values of parameters (`parse_subscription_options`), 22023 and 42602. */
const valueRefusal = (parameters: SubscriptionParameters): SubscriptionRefusal | undefined => {
  const slot = parameters.slotName;
  if (typeof slot === "string") {
    const problem =
      slot.length === 0
        ? "is too short"
        : slot.length >= 64
          ? "is too long"
          : /[^a-z0-9_]/.test(slot)
            ? "contains invalid character"
            : undefined;
    if (problem !== undefined) {
      return {
        code: "IncompatibleChange",
        message: `replication slot name ${JSON.stringify(slot)} ${problem}`,
      };
    }
  }
  if (
    parameters.synchronousCommit !== undefined &&
    !synchronousCommitValues.has(parameters.synchronousCommit.toLowerCase())
  ) {
    return {
      code: "IncompatibleChange",
      message: `invalid value for parameter "synchronous_commit": ${JSON.stringify(parameters.synchronousCommit)}`,
    };
  }
  if (
    parameters.origin !== undefined &&
    !["any", "none"].includes(parameters.origin.toLowerCase())
  ) {
    return {
      code: "IncompatibleChange",
      message: `unrecognized origin value: ${JSON.stringify(parameters.origin)}`,
    };
  }
  return undefined;
};

/** `state` with the parameters of a `CREATE` or `SET` written over it. */
const withParameters = (state: SubscriptionState, parameters: SubscriptionParameters) => ({
  ...state,
  ...(parameters.binary === undefined ? {} : { binary: parameters.binary }),
  ...(parameters.disableOnError === undefined ? {} : { disableOnError: parameters.disableOnError }),
  ...(parameters.failover === undefined ? {} : { failover: parameters.failover }),
  ...(parameters.origin === undefined
    ? {}
    : { origin: parameters.origin.toLowerCase() as "any" | "none" }),
  ...(parameters.passwordRequired === undefined
    ? {}
    : { passwordRequired: parameters.passwordRequired }),
  ...(parameters.runAsOwner === undefined ? {} : { runAsOwner: parameters.runAsOwner }),
  ...(parameters.slotName === undefined ? {} : { slotName: parameters.slotName }),
  ...(parameters.streaming === undefined ? {} : { streaming: parameters.streaming }),
  ...(parameters.synchronousCommit === undefined
    ? {}
    : {
        synchronousCommit: synchronousCommitValues.get(parameters.synchronousCommit.toLowerCase())!,
      }),
  ...(parameters.twoPhase === undefined ? {} : { twoPhase: parameters.twoPhase }),
});

const duplicate = (listed: readonly string[]): string | undefined =>
  listed.find((item, index) => listed.indexOf(item) !== index);

const usedTwice = (name: string) =>
  refuse("IncompatibleChange", `publication name ${JSON.stringify(name)} used more than once`);

/** The subscription `name` after `CREATE SUBSCRIPTION`, or why PostgreSQL refuses it. */
export const createdSubscription = (
  name: string,
  connection: string,
  publications: readonly string[],
  parameters: SubscriptionParameters | undefined,
): Outcome => {
  const repeated = duplicate(publications);
  if (repeated !== undefined) {
    return usedTwice(repeated);
  }
  const written = parameters ?? {};
  const refused = valueRefusal(written);
  if (refused !== undefined) {
    return { refusal: refused };
  }
  const connects = written.connect !== false;
  return {
    state: withParameters(
      {
        binary: false,
        connection,
        disableOnError: false,
        // Without a connection a subscription stays disabled (Decision 12.1).
        enabled: connects && written.enabled !== false,
        failover: false,
        origin: "any",
        passwordRequired: true,
        publications,
        runAsOwner: false,
        slotName: name,
        streaming: "parallel",
        synchronousCommit: "off",
        twoPhase: false,
      },
      written,
    ),
  };
};

/** `ALTER SUBSCRIPTION … SET (…)`; the checks read the subscription as it was. */
export const subscriptionWithParameters = (
  state: SubscriptionState,
  parameters: SubscriptionParameters,
): Outcome => {
  const refused = valueRefusal(parameters);
  if (refused !== undefined) {
    return { refusal: refused };
  }
  if (parameters.slotName === null && state.enabled) {
    return refuse("IncompatibleChange", "cannot set slot_name = NONE for enabled subscription");
  }
  if (parameters.failover !== undefined) {
    if (state.slotName === null) {
      return refuse(
        "IncompatibleChange",
        'cannot set option "failover" for a subscription that does not have a slot name',
      );
    }
    if (state.enabled) {
      return refuse("IncompatibleChange", 'cannot set option "failover" for enabled subscription');
    }
  }
  if (parameters.twoPhase !== undefined && state.enabled) {
    return refuse("IncompatibleChange", 'cannot set option "two_phase" for enabled subscription');
  }
  return { state: withParameters(state, parameters) };
};

/** `state` owned by `role`; the words that denote the running role clear it. */
export const withSubscriptionOwner = (
  state: SubscriptionState,
  role: string | undefined,
): SubscriptionState => {
  const { owner: _owner, ...rest } = state;
  return role === undefined ? rest : { ...rest, owner: role };
};

/** `ALTER SUBSCRIPTION … ENABLE | DISABLE`. */
export const subscriptionEnabled = (state: SubscriptionState, enabled: boolean): Outcome =>
  enabled && state.slotName === null
    ? refuse("IncompatibleChange", "cannot enable subscription that does not have a slot name")
    : { state: { ...state, enabled } };

/** `ALTER SUBSCRIPTION … REFRESH PUBLICATION`: no change, but not on a disabled subscription. */
export const subscriptionRefreshed = (state: SubscriptionState): Outcome =>
  state.enabled
    ? { state }
    : refuse(
        "IncompatibleChange",
        "ALTER SUBSCRIPTION ... REFRESH is not allowed for disabled subscriptions",
      );

/** `ALTER SUBSCRIPTION … SET | ADD | DROP PUBLICATION`, in PostgreSQL's order of checks. */
export const subscriptionPublications = (
  name: string,
  state: SubscriptionState,
  action: "ADD" | "DROP" | "SET",
  listed: readonly string[],
  refresh: boolean,
): Outcome => {
  const repeated = duplicate(listed);
  if (repeated !== undefined) {
    return usedTwice(repeated);
  }
  let publications: readonly string[] = listed;
  if (action === "ADD") {
    const present = listed.find((item) => state.publications.includes(item));
    if (present !== undefined) {
      return refuse(
        "IncompatibleChange",
        `publication ${JSON.stringify(present)} is already in subscription ${JSON.stringify(name)}`,
      );
    }
    publications = [...state.publications, ...listed];
  } else if (action === "DROP") {
    const missing = listed.find((item) => !state.publications.includes(item));
    if (missing !== undefined) {
      return refuse(
        "IncompatibleChange",
        `publication ${JSON.stringify(missing)} is not in subscription ${JSON.stringify(name)}`,
      );
    }
    publications = state.publications.filter((item) => !listed.includes(item));
    if (publications.length === 0) {
      return refuse("IncompatibleChange", "cannot drop all the publications from a subscription");
    }
  }
  if (refresh && !state.enabled) {
    return refuse(
      "IncompatibleChange",
      "ALTER SUBSCRIPTION with refresh is not allowed for disabled subscriptions",
    );
  }
  return { state: { ...state, publications } };
};

/** `ALTER SUBSCRIPTION … SKIP (lsn = …)`: the value is checked as `pg_lsn` input and `AlterSubscription` do. */
export const skipRefusal = (lsn: string | null): SubscriptionRefusal | undefined => {
  if (lsn === null) {
    return undefined;
  }
  if (!/^[0-9A-Fa-f]{1,8}\/[0-9A-Fa-f]{1,8}$/.test(lsn)) {
    return {
      code: "IncompatibleChange",
      message: `invalid input syntax for type pg_lsn: ${JSON.stringify(lsn)}`,
    };
  }
  return /^0+\/0+$/.test(lsn)
    ? { code: "IncompatibleChange", message: `invalid WAL location (LSN): ${lsn}` }
    : undefined;
};

/** The statements of the subscriptions `items`, in name order, or an error text. */
export const subscriptionStatements = (
  items: readonly DatabaseSubscription[],
): { readonly error: string } | { readonly statements: readonly Statement[] } => {
  const statements: Statement[] = [];
  for (const item of items.toSorted(bySubscription)) {
    const state = subscriptionState(item.name, item.definition);
    if (state === undefined || (state.enabled && state.slotName === null)) {
      return {
        error: `Subscription ${item.name} has a definition PostgreSQL does not represent`,
      };
    }
    // The subscription is created without connecting, so that it runs in the migration transaction.
    const parameters: SubscriptionParameters = {
      ...(state.binary ? { binary: true } : {}),
      connect: false,
      ...(state.disableOnError ? { disableOnError: true } : {}),
      ...(state.failover ? { failover: true } : {}),
      ...(state.origin === "none" ? { origin: "none" } : {}),
      ...(state.passwordRequired ? {} : { passwordRequired: false }),
      ...(state.runAsOwner ? { runAsOwner: true } : {}),
      ...(state.slotName === item.name ? {} : { slotName: state.slotName }),
      ...(state.streaming === "parallel" ? {} : { streaming: state.streaming }),
      ...(state.synchronousCommit === "off" ? {} : { synchronousCommit: state.synchronousCommit }),
      ...(state.twoPhase ? { twoPhase: true } : {}),
    };
    statements.push({
      _tag: "CreateSubscription",
      connection: state.connection,
      name: item.name,
      parameters,
      publications: state.publications,
    });
    if (state.enabled) {
      statements.push({ _tag: "AlterSubscriptionState", enabled: true, name: item.name });
    }
    if (state.owner !== undefined) {
      statements.push({ _tag: "AlterSubscriptionOwner", name: item.name, role: state.owner });
    }
  }
  return { statements };
};
