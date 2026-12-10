import { lexemeOf } from "@uncutsql/codec";

import { triviaStep } from "./trivia.ts";

/** Skip leading trivia outside the located codec, keeping spans on actual tokens. */
export const lexeme = lexemeOf(triviaStep);
