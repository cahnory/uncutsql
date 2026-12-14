// ADR 0055 Decision 2: a probe replayed as migration document 1 after its setup, document 0.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Data, Effect } from "effect";

import { replayProbe, SchemaDiffError } from "../src/index.ts";
import type { DatabaseSchema, Dialect, DiffDiagnostic, StatementFlow } from "../src/index.ts";

class StubParseError extends Data.TaggedError("StubParseError")<{ readonly message: string }> {}

/** An AST is its source text; `combineSchemas` joins the parts. */
interface Stub {
  readonly diagnostics?: readonly DiffDiagnostic[];
  readonly flowDiagnostics?: readonly DiffDiagnostic[];
  readonly flows?: readonly StatementFlow[];
  readonly multipart?: boolean;
  readonly otherFailure?: boolean;
  readonly withFlow?: boolean;
}

const diagnostic = (
  statement: number | undefined,
  document: number | undefined,
  message: string,
): DiffDiagnostic =>
  ({
    code: "Test",
    message,
    side: "after",
    ...(statement === undefined ? {} : { statement }),
    ...(document === undefined ? {} : { document }),
  }) as DiffDiagnostic;

const flow = (document: number | undefined, statement: number) =>
  ({ ...(document === undefined ? {} : { document }), statement }) as unknown as StatementFlow;

const dialectOf = (stub: Stub): Dialect<string, never, Error, never> =>
  ({
    ...(stub.multipart === false
      ? {}
      : { combineSchemas: (parts: readonly string[]) => parts.join("\n") }),
    name: "stub",
    parse: (source: string) =>
      source.includes("BAD")
        ? Effect.fail(new StubParseError({ message: `cannot parse ${source}` }))
        : Effect.succeed(source),
    toDatabaseSchema: () =>
      stub.otherFailure
        ? Effect.fail(new Error("boom"))
        : stub.diagnostics
          ? Effect.fail(new SchemaDiffError({ diagnostics: stub.diagnostics }))
          : Effect.succeed({ tables: [] } as unknown as DatabaseSchema),
    ...(stub.withFlow || stub.flows || stub.flowDiagnostics
      ? {
          toDataFlow: () =>
            stub.flowDiagnostics
              ? Effect.fail(new SchemaDiffError({ diagnostics: stub.flowDiagnostics }))
              : Effect.succeed(stub.flows ?? []),
        }
      : {}),
  }) as unknown as Dialect<string, never, Error, never>;

const run = (stub: Stub, setup = "S", probe = "P") =>
  Effect.runSync(Effect.result(replayProbe(dialectOf(stub), setup, probe)));

const success = (stub: Stub, setup?: string, probe?: string) => {
  const result = run(stub, setup, probe);
  assert.equal(result._tag, "Success");
  return result._tag === "Success" ? result.success : (undefined as never);
};

test("a setup that does not parse is SetupUnparsed", () => {
  assert.deepEqual(success({}, "BAD", "P"), {
    _tag: "SetupUnparsed",
    message: "cannot parse BAD",
  });
});

test("a probe that does not parse is ProbeUnparsed", () => {
  assert.deepEqual(success({}, "S", "BAD"), { _tag: "ProbeUnparsed", message: "cannot parse BAD" });
});

test("a replay without diagnostics is Replayed with no flows when the dialect has no toDataFlow", () => {
  assert.deepEqual(success({}), { _tag: "Replayed", diagnostics: [], flows: [] });
});

test("a diagnostic of a setup statement is SetupFailed", () => {
  const setup = diagnostic(1, 0, "setup");
  const probe = diagnostic(0, 1, "probe");
  assert.deepEqual(success({ diagnostics: [probe, setup] }), {
    _tag: "SetupFailed",
    diagnostics: [setup],
  });
  assert.equal(
    (success({ diagnostics: [diagnostic(0, undefined, "no document")] }) as { _tag: string })._tag,
    "SetupFailed",
  );
});

test("diagnostics of the probe, or without a statement, are Replayed with no flows", () => {
  const unlocated = diagnostic(undefined, undefined, "unlocated");
  const probe = diagnostic(0, 1, "probe");
  assert.deepEqual(success({ diagnostics: [probe, unlocated] }), {
    _tag: "Replayed",
    diagnostics: [unlocated, probe],
    flows: [],
  });
});

test("diagnostics are sorted: no statement first, then document, then statement", () => {
  const items = [
    diagnostic(2, 0, "d0s2"),
    diagnostic(0, 1, "d1s0"),
    diagnostic(undefined, 1, "none"),
    diagnostic(1, 0, "d0s1"),
  ];
  const result = success({ diagnostics: items });
  assert.equal(result._tag, "SetupFailed");
  assert.deepEqual(
    (result as { diagnostics: readonly DiffDiagnostic[] }).diagnostics.map((item) => item.message),
    ["d0s1", "d0s2"],
  );
  const probes = success({
    diagnostics: [diagnostic(3, 1, "b"), diagnostic(1, 2, "c"), diagnostic(1, 1, "a")],
  });
  assert.deepEqual(
    (probes as { diagnostics: readonly DiffDiagnostic[] }).diagnostics.map((item) => item.message),
    ["a", "b", "c"],
  );
});

test("flows are those of document 1", () => {
  const probeFlows = [flow(1, 0), flow(1, 1)];
  const result = success({ flows: [flow(0, 0), flow(undefined, 1), ...probeFlows] });
  assert.deepEqual(result, { _tag: "Replayed", diagnostics: [], flows: probeFlows });
});

test("a toDataFlow failure is split like a structural one", () => {
  const probe = diagnostic(0, 1, "flow");
  assert.deepEqual(success({ flowDiagnostics: [probe] }), {
    _tag: "Replayed",
    diagnostics: [probe],
    flows: [],
  });
  const setup = diagnostic(0, 0, "setup flow");
  assert.deepEqual(success({ flowDiagnostics: [setup, probe] }), {
    _tag: "SetupFailed",
    diagnostics: [setup],
  });
});

test("another failure propagates", () => {
  const result = run({ otherFailure: true });
  assert.equal(result._tag, "Failure");
  assert.equal(result._tag === "Failure" ? result.failure.message : "", "boom");
});

test("a dialect without combineSchemas fails", () => {
  const result = run({ multipart: false });
  assert.equal(result._tag, "Failure");
  assert.equal(
    result._tag === "Failure" ? result.failure.message : "",
    "Dialect stub does not support multipart schemas",
  );
});

/** An AST is its text; `toDatabaseSchema` and `toDataFlow` answer by what the text contains. */
const documentDialect = (failures: {
  readonly alone?: DiffDiagnostic[];
  readonly whole?: DiffDiagnostic[];
}): Dialect<string, never, Error, never> =>
  ({
    combineSchemas: (parts: readonly string[]) => parts.join("\n"),
    name: "stub",
    parse: (source: string) =>
      source.includes("BAD")
        ? Effect.fail(new StubParseError({ message: `cannot parse ${source}` }))
        : Effect.succeed(source),
    toDatabaseSchema: () => Effect.succeed({ tables: [] } as unknown as DatabaseSchema),
    toDataFlow: (ast: string) => {
      const diagnostics = ast.includes("\n") ? failures.whole : failures.alone;
      return diagnostics
        ? Effect.fail(new SchemaDiffError({ diagnostics }))
        : Effect.succeed(ast.split("\n").map((_, index) => flow(0, index)));
    },
  }) as unknown as Dialect<string, never, Error, never>;

const oneDocument = (dialect: Dialect<string, never, Error, never>, setup = "S", probe = "P") => {
  const result = Effect.runSync(
    Effect.result(replayProbe(dialect, setup, probe, { oneDocument: true })),
  );
  assert.equal(result._tag, "Success");
  return result._tag === "Success" ? result.success : (undefined as never);
};

test("oneDocument: the flows are those of the probe's statements", () => {
  assert.deepEqual(oneDocument(documentDialect({}), "S", "P"), {
    _tag: "Replayed",
    diagnostics: [],
    flows: [flow(0, 1)],
  });
});

test("oneDocument: a setup statement whose flow appears only with the probe is not a probe flow", () => {
  // The setup (statements 0 to 2) has no flow for statement 1 alone; with the probe it has one,
  // and it stays a setup statement.
  const dialect = {
    ...documentDialect({}),
    toDataFlow: (ast: string) =>
      Effect.succeed(
        ast.endsWith("P")
          ? [flow(0, 0), flow(0, 1), flow(0, 2), flow(0, 3)]
          : [flow(0, 0), flow(0, 2)],
      ),
  } as unknown as Dialect<string, never, Error, never>;
  assert.deepEqual(oneDocument(dialect, "S0\nS1\nS2", "P"), {
    _tag: "Replayed",
    diagnostics: [],
    flows: [flow(0, 3)],
  });
});

test("oneDocument: a setup that fails alone is SetupFailed", () => {
  const items = [diagnostic(1, 0, "b"), diagnostic(0, 0, "a")];
  assert.deepEqual(oneDocument(documentDialect({ alone: items })), {
    _tag: "SetupFailed",
    diagnostics: [items[1], items[0]],
  });
});

test("oneDocument: a diagnostic of the combined document is Replayed", () => {
  const items = [diagnostic(1, 0, "b"), diagnostic(0, 0, "a")];
  assert.deepEqual(oneDocument(documentDialect({ whole: items })), {
    _tag: "Replayed",
    diagnostics: [items[1], items[0]],
    flows: [],
  });
});

test("oneDocument: unparsed texts keep their outcomes", () => {
  const dialect = documentDialect({});
  assert.equal(oneDocument(dialect, "BAD", "P")._tag, "SetupUnparsed");
  assert.equal(oneDocument(dialect, "S", "BAD")._tag, "ProbeUnparsed");
  const together: Dialect<string, never, Error, never> = {
    ...dialect,
    parse: (source: string) =>
      source.includes("\n")
        ? Effect.fail(new StubParseError({ message: "combined" }))
        : Effect.succeed(source),
  } as never;
  assert.deepEqual(oneDocument(together), { _tag: "ProbeUnparsed", message: "combined" });
});

test("without oneDocument the setup and the probe are two documents", () => {
  const items = [diagnostic(0, 1, "probe")];
  const dialect = documentDialect({ whole: items });
  const result = Effect.runSync(Effect.result(replayProbe(dialect, "S", "P")));
  assert.deepEqual(result._tag === "Success" ? result.success : undefined, {
    _tag: "Replayed",
    diagnostics: items,
    flows: [],
  });
});
