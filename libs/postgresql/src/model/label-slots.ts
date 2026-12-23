// Security labels (ADR 0073 Decision 13) and access lists (ADR 0074 Decision 5) are held in the
// replay's `comments` map, so they follow the objects whose comments they follow. A label's slot is
// `["securityLabel", provider | null, ...slot of its object]`, a list's `["privileges", ...slot of
// its object]`. The slot of an object that a declared extension provides is
// `["provided", extension, kind, key]`, with `kind` `function`, `language`, `type`, `table`,
// `view`, `sequence`, `column` or `foreignDataWrapper`.

const labelKind = "securityLabel";
const listKind = "privileges";

/** The slot of the label of `provider` on the object of `slot`. */
export const labelSlot = (provider: string | undefined, slot: string): string =>
  JSON.stringify([labelKind, provider ?? null, ...(JSON.parse(slot) as readonly string[])]);

/** The slot of the access list of the object of `slot`. */
export const privilegeSlot = (slot: string): string =>
  JSON.stringify([listKind, ...(JSON.parse(slot) as readonly string[])]);

/** What is attached to an object besides its comment. */
export interface AttachedSlot {
  /** The same attachment on the object of another slot. */
  readonly on: (slot: string) => string;
  /** The slot of the object. */
  readonly slot: readonly string[];
}

/** The attachment a slot holds, or none for the slot of a comment. */
export const readAttachedSlot = (slot: string): AttachedSlot | undefined => {
  const parts = JSON.parse(slot) as readonly (string | null)[];
  if (parts[0] === labelKind) {
    const provider = parts[1] ?? undefined;
    return {
      on: (object) => labelSlot(provider, object),
      slot: parts.slice(2) as readonly string[],
    };
  }
  return parts[0] === listKind
    ? { on: privilegeSlot, slot: parts.slice(1) as readonly string[] }
    : undefined;
};

/** The provider and the object slot of a label slot; none for any other slot. */
export const readLabelSlot = (
  slot: string,
): { readonly provider: string | undefined; readonly slot: readonly string[] } | undefined => {
  const parts = JSON.parse(slot) as readonly (string | null)[];
  return parts[0] === labelKind
    ? { provider: parts[1] ?? undefined, slot: parts.slice(2) as readonly string[] }
    : undefined;
};

/** The object slot of an access list slot; none for any other slot. */
export const readPrivilegeSlot = (slot: string): readonly string[] | undefined => {
  const parts = JSON.parse(slot) as readonly string[];
  return parts[0] === listKind ? parts.slice(1) : undefined;
};

/** The slot kind of an identity column's sequence, `["identitySequence", table key, column]`. */
export const identitySequenceKind = "identitySequence";

/** The slot kind of a column of that sequence: the sequence column is part of the kind. */
export const identitySequenceColumnKind = (column: string): string =>
  `${identitySequenceKind}:${column}`;

/** The column of an identity sequence that `kind` names, if it is the kind of one. */
export const identitySequenceColumnOf = (kind: string): string | undefined =>
  kind.startsWith(identitySequenceColumnKind(""))
    ? kind.slice(identitySequenceColumnKind("").length)
    : undefined;

/** Whether the slot kind is that of an identity column's sequence or of one of its columns. */
export const isIdentitySequenceKind = (kind: string): boolean =>
  kind === identitySequenceKind || identitySequenceColumnOf(kind) !== undefined;

/** The slot of an object that the extension `extension` provides. */
export const providedSlot = (extension: string, slot: readonly string[]): readonly string[] => [
  "provided",
  extension,
  ...slot,
];

/** Deletes the comment of `slot` and everything attached to its object. */
export const forgetSlot = (comments: Map<string, string>, slot: string): void => {
  comments.delete(slot);
  for (const key of comments.keys()) {
    const attached = readAttachedSlot(key);
    if (attached !== undefined && JSON.stringify(attached.slot) === slot) {
      comments.delete(key);
    }
  }
};

/** Moves the comment of `from` and everything attached to its object to `to`. */
export const moveSlot = (comments: Map<string, string>, from: string, to: string): void => {
  if (from === to) {
    return;
  }
  const moved = [...comments].flatMap(([key, text]) => {
    const attached = readAttachedSlot(key);
    if (attached !== undefined) {
      return JSON.stringify(attached.slot) === from ? [[key, attached.on(to), text] as const] : [];
    }
    return key === from ? [[key, to, text] as const] : [];
  });
  for (const [key] of moved) {
    comments.delete(key);
  }
  for (const [, key, text] of moved) {
    comments.set(key, text);
  }
};

/** Deletes what is attached to the objects that a dropped extension provided. */
export const forgetProvided = (comments: Map<string, string>, extension: string): void => {
  for (const key of comments.keys()) {
    const slot = readAttachedSlot(key)?.slot;
    if (slot?.[0] === "provided" && slot[1] === extension) {
      comments.delete(key);
    }
  }
};

/**
 * Deletes what is attached to objects that are gone and that no drop removes by slot: `exists`
 * tells, for a slot kind, key and member, whether the object is still there, or nothing for the
 * kinds it does not check.
 */
export const pruneAttached = (
  comments: Map<string, string>,
  exists: (kind: string, key: string, member: string | undefined) => boolean | undefined,
): void => {
  for (const key of comments.keys()) {
    const attached = readAttachedSlot(key);
    if (
      attached !== undefined &&
      exists(attached.slot[0]!, attached.slot[1]!, attached.slot[2]) === false
    ) {
      comments.delete(key);
    }
  }
};
