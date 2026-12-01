import { mysqlTrivia } from "@uncutsql/mysql/tokens";
import type { MysqlTrivia } from "@uncutsql/mysql/tokens";

/** The committed error at a `/*M!` comment (ADR 0012 Decision 3, row 2). */
export const mariadbCommentMessage =
  "MariaDB version comments (/*M!) are not supported: MariaDB executes their content";

/**
 * MariaDB 12.3.4's comment rules: MySQL's (`/*!` and `/*+` rejected), plus `/*M!`, which the
 * server executes. The match is case-sensitive, as on the server (probe P3): `/*m!` is a plain
 * comment.
 */
export const withMariadbComments = (base: MysqlTrivia): MysqlTrivia =>
  Object.freeze({
    rejected: Object.freeze([
      ...base.rejected,
      Object.freeze({ message: mariadbCommentMessage, prefix: "/*M!" }),
    ]),
  });

/** MariaDB's comment rules, as data. */
export const mariadbTrivia: MysqlTrivia = withMariadbComments(mysqlTrivia);
