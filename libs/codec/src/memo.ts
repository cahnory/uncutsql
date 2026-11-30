import type { Codec } from "./model.ts";

/**
 * Builds one codec per precedence and reuses it. The memo belongs to the caller, so
 * every assembly owns its codecs: create it inside the factory that assembles them,
 * never at module level.
 */
export const memoizeByPrecedence = <A>(
  build: (precedence: number) => Codec<A>,
): ((precedence: number) => Codec<A>) => {
  const memo = new Map<number, Codec<A>>();
  return (precedence) => {
    const known = memo.get(precedence);
    if (known !== undefined) {
      return known;
    }
    const codec = build(precedence);
    memo.set(precedence, codec);
    return codec;
  };
};
