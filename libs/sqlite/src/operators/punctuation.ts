import { exactToken } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { lexeme } from "./lexeme.ts";

export const punctuation = (text: string, printed = text): Codec<void> =>
  lexeme(exactToken(text, printed));
