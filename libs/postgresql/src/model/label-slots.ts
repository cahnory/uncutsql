// Security labels are held in the replay's `comments` map, so they follow the objects whose
// comments they follow (ADR 0073 Decision 13). A label's slot is `["securityLabel", provider |
// null, ...slot of its object]`; the slot of an object that a declared extension provides is
// `["provided", extension, kind, key]`, with `kind` `function`, `language` or `type`.

const labelKind = "securityLabel";

/** The slot of the label of `provider` on the object of `slot`. */
export const labelSlot = (provider: string | undefined, slot: string): string =>
  JSON.stringify([labelKind, provider ?? null, ...(JSON.parse(slot) as readonly string[])]);

/** The provider and the object slot of a label slot; none for the slot of a comment. */
export const readLabelSlot = (
  slot: string,
): { readonly provider: string | undefined; readonly slot: readonly string[] } | undefined => {
  const parts = JSON.parse(slot) as readonly (string | null)[];
  return parts[0] === labelKind
    ? { provider: parts[1] ?? undefined, slot: parts.slice(2) as readonly string[] }
    : undefined;
};

/** The slot of an object that the extension `extension` provides. */
export const providedSlot = (extension: string, slot: readonly string[]): readonly string[] => [
  "provided",
  extension,
  ...slot,
];

/** Deletes the comment of `slot` and every label of its object. */
export const forgetSlot = (comments: Map<string, string>, slot: string): void => {
  comments.delete(slot);
  for (const key of comments.keys()) {
    if (readLabelSlot(key) !== undefined && JSON.stringify(readLabelSlot(key)!.slot) === slot) {
      comments.delete(key);
    }
  }
};

/** Moves the comment of `from` and every label of its object to `to`. */
export const moveSlot = (comments: Map<string, string>, from: string, to: string): void => {
  if (from === to) {
    return;
  }
  const moved = [...comments].flatMap(([key, text]) => {
    const label = readLabelSlot(key);
    if (label !== undefined) {
      return JSON.stringify(label.slot) === from
        ? [[key, labelSlot(label.provider, to), text] as const]
        : [];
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

/** Deletes the labels of the objects that a dropped extension provided. */
export const forgetProvided = (comments: Map<string, string>, extension: string): void => {
  for (const key of comments.keys()) {
    const label = readLabelSlot(key);
    if (label?.slot[0] === "provided" && label.slot[1] === extension) {
      comments.delete(key);
    }
  }
};

/**
 * Deletes the labels of objects that hold their own comment and are gone: `exists` tells, for the
 * slot kinds `domain`, `eventTrigger`, `language`, `publication` and `subscription`, whether the
 * key is still declared.
 */
export const pruneLabels = (
  comments: Map<string, string>,
  exists: (kind: string, key: string) => boolean | undefined,
): void => {
  for (const key of comments.keys()) {
    const label = readLabelSlot(key);
    if (label !== undefined && exists(label.slot[0]!, label.slot[1]!) === false) {
      comments.delete(key);
    }
  }
};
