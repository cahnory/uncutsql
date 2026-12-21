import type { CommentOn, CommentTarget } from "../codecs/comment.ts";

/** The `COMMENT ON` of an object, or none without a comment. */
export const commentStatements = (
  comment: string | undefined,
  target: () => CommentTarget,
): readonly CommentOn[] =>
  comment === undefined ? [] : [{ _tag: "CommentOn", target: target(), text: comment }];
