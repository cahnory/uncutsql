// Password redaction for URL-like migration targets, shared by the network drivers.

const anyScheme = /^[a-z][a-z0-9+.-]*:\/\//i;
const queryPassword = /([?&]password=)([^&#\s]*)/gi;
const mask = "***";

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A URL of one of `schemes` quoted in a message, without the punctuation that follows it in prose. */
const embeddedUrlOf = (schemes: readonly string[]): RegExp =>
  new RegExp(
    `(?:${schemes.map(escapeRegExp).join("|")}):\\/\\/(?:[^\\s'"\`<>]*[^\\s'"\`<>.,;:)\\]])?`,
    "gi",
  );

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** The user-info password of a URL-like target and the offsets of its raw text, if any. */
const userInfoPassword = (target: string): { end: number; start: number } | undefined => {
  const scheme = anyScheme.exec(target);
  if (!scheme) {
    return undefined;
  }
  const authorityStart = scheme[0].length;
  const queryStart = target.indexOf("?", authorityStart);
  const candidate = target.slice(authorityStart, queryStart < 0 ? undefined : queryStart);
  // The user information ends at the last "@" so that an unencoded "@" or "/" in the password is
  // still masked.
  const at = candidate.lastIndexOf("@");
  const colon = at < 0 ? -1 : candidate.slice(0, at).indexOf(":");
  if (colon < 0) {
    return undefined;
  }
  return { end: authorityStart + at, start: authorityStart + colon + 1 };
};

/** The passwords written in a target, raw and decoded. */
const passwords = (target: string): readonly string[] => {
  const found = new Set<string>();
  const info = userInfoPassword(target);
  if (info && info.end > info.start) {
    const raw = target.slice(info.start, info.end);
    found.add(raw).add(decode(raw));
  }
  for (const match of target.matchAll(queryPassword)) {
    if (match[2]) {
      found
        .add(match[2])
        .add(decode(match[2]))
        .add(decode(match[2].replaceAll("+", " ")));
    }
  }
  return [...found];
};

/** The target with the password of its user information and of any `password` parameter masked. */
export const redactUrlTarget = (target: string): string => {
  const info = userInfoPassword(target);
  const masked =
    info && info.end > info.start
      ? target.slice(0, info.start) + mask + target.slice(info.end)
      : target;
  return masked.replace(queryPassword, (_, prefix: string, value: string) =>
    value === "" ? prefix : prefix + mask,
  );
};

/** What {@link redactUrlMessage} masks besides the URLs of its schemes. */
export interface UrlRedaction {
  /** URL schemes, without `://`, whose URLs are redacted wherever they appear in a message. */
  readonly schemes: readonly string[];
  /** Other secrets to mask, such as a password supplied through the environment. */
  readonly secrets?: readonly string[];
  /** The target whose passwords, raw and decoded, are masked wherever they appear. */
  readonly target?: string | undefined;
}

/** Masks in `message` the passwords of the target, the extra secrets and any URL of the schemes. */
export const redactUrlMessage = (
  message: string,
  { schemes, secrets = [], target }: UrlRedaction,
): string => {
  let text = message;
  if (target !== undefined) {
    text = text.split(target).join(redactUrlTarget(target));
  }
  // Longest first, so that a secret containing another is masked whole.
  const all = [...(target === undefined ? [] : passwords(target)), ...secrets]
    .filter((secret) => secret !== "")
    .toSorted((a, b) => b.length - a.length);
  for (const secret of all) {
    text = text.split(secret).join(mask);
  }
  return text.replace(embeddedUrlOf(schemes), (url) => redactUrlTarget(url));
};
