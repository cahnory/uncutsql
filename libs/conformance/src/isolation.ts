import assert from "node:assert/strict";

/**
 * Takes a snapshot of a corpus output and of the module-level state that grammars read. Call it
 * at module load, before other instances are built, and `assertUnchanged` after building them:
 * the corpus output must be byte-identical and the shared state deeply equal. `corpus` is the
 * output taken at capture.
 */
export const captureIsolation = (snapshot: {
  readonly corpus: () => ReadonlyMap<string, string>;
  readonly sharedState: () => unknown;
}): { readonly assertUnchanged: () => void; readonly corpus: ReadonlyMap<string, string> } => {
  const corpus = snapshot.corpus();
  const state = snapshot.sharedState();
  return {
    assertUnchanged: () => {
      const after = snapshot.corpus();
      assert.deepEqual([...after.keys()], [...corpus.keys()], "the corpus files are unchanged");
      for (const [file, output] of corpus) {
        assert.equal(after.get(file), output, file);
      }
      assert.deepEqual(snapshot.sharedState(), state, "the shared state is unchanged");
    },
    corpus,
  };
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;
const isCodec = (value: Readonly<Record<string, unknown>>): boolean =>
  typeof value.decode === "function" && typeof value.encode === "function";

/**
 * Checks that grammar instances are independent frozen records: each instance and each of its
 * record fields (objects that are not codecs) is frozen, assigning a field throws, and every
 * listed field is a distinct object in each pair of instances.
 */
export const assertIndependent = (
  instances: Readonly<Record<string, object>>,
  fields: readonly string[],
): void => {
  assert.ok(fields.length > 0, "at least one field is compared");
  const [first] = fields;
  for (const [name, instance] of Object.entries(instances)) {
    assert.ok(Object.isFrozen(instance), `${name} is frozen`);
    for (const [field, value] of Object.entries(instance)) {
      if (isRecord(value) && !isCodec(value)) {
        assert.ok(Object.isFrozen(value), `${name}.${field} is frozen`);
      }
    }
    assert.throws(() => Object.assign(instance, { [first ?? ""]: undefined }), TypeError);
    for (const field of fields) {
      assert.ok(Object.hasOwn(instance, field), `${name} has ${field}`);
    }
    for (const [other, peer] of Object.entries(instances)) {
      if (other !== name) {
        for (const field of fields) {
          assert.notEqual(
            (instance as Record<string, unknown>)[field],
            (peer as Record<string, unknown>)[field],
            `${name}.${field} and ${other}.${field}`,
          );
        }
      }
    }
  }
};
