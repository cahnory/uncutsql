import { Effect } from "effect";

import {
  make,
  optional,
  parseError,
  prefixed,
  struct,
  taggedUnion,
  transform,
} from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../operators/keyword-choice.ts";
import { keyword } from "../operators/keyword.ts";
import { restricted } from "../operators/restricted.ts";
import type { FrameBoundary, WindowFrame } from "./expression/types.ts";

const specialBoundaryPrefix = optional(keywordChoice(["UNBOUNDED", "CURRENT"]));

const side = <Self>(boundary: FrameBoundary<Self>) =>
  boundary._tag === "OffsetBoundary" ? boundary.direction : boundary.value;

/** SQLite's "unsupported frame specification". Without `AND`, a frame ends at the current row. */
const ordered = <Self>({ end, start }: WindowFrame<Self>): boolean => {
  const first = side(start);
  const last = end === undefined ? "CURRENT ROW" : side(end);
  return !(
    (first === "CURRENT ROW" && last === "PRECEDING") ||
    (first === "FOLLOWING" && (last === "PRECEDING" || last === "CURRENT ROW"))
  );
};

export const windowFrame = <Self>(expression: Codec<Self>): Codec<WindowFrame<Self>> => {
  const offsetExpression = make<Self>({
    decode: (cursor) =>
      Effect.flatMap(specialBoundaryPrefix.decode(cursor), (prefix) =>
        prefix.value === undefined
          ? expression.decode(cursor)
          : Effect.fail(parseError(cursor, "frame offset expression")),
      ),
    encode: expression.encode,
  });
  const boundary = (start: boolean): Codec<FrameBoundary<Self>> =>
    taggedUnion({
      SpecialBoundary: transform(
        keywordChoice(
          start ? ["UNBOUNDED PRECEDING", "CURRENT ROW"] : ["UNBOUNDED FOLLOWING", "CURRENT ROW"],
        ),
        {
          decode: (value) => ({ _tag: "SpecialBoundary" as const, value }),
          encode: (value) => value.value,
        },
      ),
      OffsetBoundary: transform(
        struct(
          { value: offsetExpression, direction: keywordChoice(["PRECEDING", "FOLLOWING"]) },
          " ",
        ),
        {
          decode: (value) => ({ _tag: "OffsetBoundary" as const, ...value }),
          encode: (value) => value,
        },
      ),
    });
  const bounds = taggedUnion({
    BetweenBounds: transform(
      prefixed(
        keyword("BETWEEN"),
        struct(
          {
            start: boundary(true),
            end: prefixed(keyword("AND"), boundary(false), " "),
          },
          " ",
        ),
        " ",
      ),
      {
        decode: (value) => ({ _tag: "BetweenBounds" as const, ...value }),
        encode: (value) => value,
      },
    ),
    SingleBound: transform(boundary(true), {
      decode: (start) => ({ _tag: "SingleBound" as const, start }),
      encode: (value) => value.start,
    }),
  });
  const frame = transform(
    struct(
      {
        unit: keywordChoice(["ROWS", "RANGE", "GROUPS"]),
        bounds,
        exclude: optional(
          prefixed(
            keyword("EXCLUDE"),
            keywordChoice(["NO OTHERS", "CURRENT ROW", "GROUP", "TIES"]),
            " ",
          ),
        ),
      },
      " ",
    ),
    {
      decode: ({ bounds, exclude, unit }): WindowFrame<Self> => ({
        start: bounds.start,
        unit,
        ...(bounds._tag === "BetweenBounds" ? { end: bounds.end } : {}),
        ...(exclude === undefined ? {} : { exclude }),
      }),
      encode: (value: WindowFrame<Self>) => ({
        bounds:
          value.end === undefined
            ? { _tag: "SingleBound" as const, start: value.start }
            : { _tag: "BetweenBounds" as const, end: value.end, start: value.start },
        exclude: value.exclude,
        unit: value.unit,
      }),
    },
  );
  return restricted(frame, "a frame whose end is not before its start", ordered);
};
