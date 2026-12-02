import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { commentObjects } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

/** Fails for a model with comments, which are not written yet (ADR 0029). */
export const refuseComments = (model: DatabaseSchema): Effect.Effect<void, EncodeError> => {
  const comments = commentObjects([model]);
  return comments.length
    ? Effect.fail(
        new EncodeError({
          message: comments
            .map(
              (item) =>
                `UnsupportedComment: ${item.label}: comments are not supported in PostgreSQL yet`,
            )
            .join("; "),
        }),
      )
    : Effect.void;
};
