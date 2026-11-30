# @uncutsql/codec

Bidirectional codecs for [Effect](https://effect.website): one grammar definition both **parses**
text into a typed value and **encodes** the value back into canonical text. UncutSQL's SQL
dialects are built with it.

**You do not need this package to use UncutSQL.** Install it if you write a dialect, or want
to use the dialects' grammars with source maps and tracing.

```sh
npm install @uncutsql/codec effect
```

## What a codec gives you

Grammars are composed from small rules. Wrapping a rule with `document(rule, trivia)` gives a
codec for a whole text: surrounding whitespace and comments are accepted, and the input must
be fully consumed. A document codec, such as `Sqlite.schema`, exposes:

- `decode(text)`: an `Effect` that succeeds with the typed value or fails with a `ParseError`
  carrying the line, column, what was expected, and whether the parser had committed to a
  branch;
- `encode(value)`: an `Effect` that produces canonical text, or fails with an `EncodeError`;
- `decodeWithSourceMap(text)`: the value along with a tree of named source spans, for editor
  features such as diagnostics and go to definition.

Decoding what was encoded gives back the same value, which is what makes `uncutsql format`
safe.

## Trace a grammar

`observe` wraps a codec, or a single rule, with Effect spans and debug logs. It never logs the
source text or the parsed values. You choose the logger, level and tracing exporter.

```ts
import { Effect, Logger, References } from "effect";

import * as Codec from "@uncutsql/codec";
import * as Sqlite from "@uncutsql/sqlite";
import { trivia } from "@uncutsql/sqlite/tokens";

const createTable = Codec.document(
  Codec.observe("sqlite.createTable", Sqlite.createTableGrammar),
  trivia,
);

await Effect.runPromise(
  createTable
    .decode("CREATE TABLE t (id INTEGER)")
    .pipe(
      Effect.annotateLogs({ filename: "schema.sql" }),
      Effect.provideService(References.MinimumLogLevel, "Debug"),
      Effect.provide(Logger.layer([Logger.consoleJson])),
    ),
);
```

The combinators and the cursor model are described in [DEVELOPMENT.md](DEVELOPMENT.md) and
in the [architecture notes](../../docs/architecture.md).
