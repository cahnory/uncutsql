import type { Codec } from "@uncutsql/codec";
import { triviaCodec, triviaSkipper } from "@uncutsql/mysql/tokens";

import { mariadbTrivia } from "./lexer/trivia.ts";

/** MariaDB's comment rules, which the driver's script protocol splits with. */
export { mariadbTrivia };

/** The skipper of MariaDB's comment rules: the offset of the first character that is not trivia. */
export const skipMariadbTrivia: (source: string, offset: number) => number =
  triviaSkipper(mariadbTrivia);

/** The trivia codec of MariaDB's comment rules. */
export const trivia: Codec<void> = triviaCodec(mariadbTrivia);
