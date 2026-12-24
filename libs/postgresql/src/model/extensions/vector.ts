// pgvector, written by hand from its documentation and the corpus (`public.vector(20)`,
// `USING hnsw (embedding public.vector_cosine_ops)`). A HYPOTHESIS until the native check runs
// against a server with pgvector: the embedded server does not provide it. It lists the documented
// functions, operators and casts only, without the support functions. The operator families are
// the implicit ones of its operator classes, which carry their names.
import { immutable, operatorClass } from "./entry.ts";
import type {
  ExtensionCast,
  ExtensionEntry,
  ExtensionFunction,
  ExtensionOperator,
  ExtensionType,
} from "./entry.ts";

const dimensions = (name: string, max: number): ExtensionType => ({
  arrays: true,
  modifier: { kind: "positive integer", max, min: 1 },
  name,
  storage: "EXTERNAL",
});

/** `name(type, type) -> double precision`, for each type. */
const distance = (name: string, ...types: readonly string[]): readonly ExtensionFunction[] =>
  types.map((type) => immutable(name, [type, type], "double precision"));

const operatorOf = (name: string, type: string, result: string): ExtensionOperator => ({
  left: type,
  name,
  result,
  right: type,
});

const assignment = (source: string, target: string): ExtensionCast => ({
  context: "assignment",
  method: "function",
  source,
  target,
});

const implicit = (type: string): ExtensionCast => ({
  context: "implicit",
  method: "function",
  source: type,
  target: type,
});

const dense = ["halfvec", "vector"] as const;
const all = ["halfvec", "sparsevec", "vector"] as const;

const classes = [
  operatorClass("btree", "halfvec_ops", "halfvec", true),
  operatorClass("btree", "sparsevec_ops", "sparsevec", true),
  operatorClass("btree", "vector_ops", "vector", true),
  operatorClass("hnsw", "bit_hamming_ops", "bit"),
  operatorClass("hnsw", "bit_jaccard_ops", "bit"),
  operatorClass("hnsw", "halfvec_cosine_ops", "halfvec"),
  operatorClass("hnsw", "halfvec_ip_ops", "halfvec"),
  operatorClass("hnsw", "halfvec_l1_ops", "halfvec"),
  operatorClass("hnsw", "halfvec_l2_ops", "halfvec"),
  operatorClass("hnsw", "sparsevec_cosine_ops", "sparsevec"),
  operatorClass("hnsw", "sparsevec_ip_ops", "sparsevec"),
  operatorClass("hnsw", "sparsevec_l1_ops", "sparsevec"),
  operatorClass("hnsw", "sparsevec_l2_ops", "sparsevec"),
  operatorClass("hnsw", "vector_cosine_ops", "vector"),
  operatorClass("hnsw", "vector_ip_ops", "vector"),
  operatorClass("hnsw", "vector_l1_ops", "vector"),
  operatorClass("hnsw", "vector_l2_ops", "vector"),
  operatorClass("ivfflat", "bit_hamming_ops", "bit"),
  operatorClass("ivfflat", "halfvec_cosine_ops", "halfvec"),
  operatorClass("ivfflat", "halfvec_ip_ops", "halfvec"),
  operatorClass("ivfflat", "halfvec_l2_ops", "halfvec"),
  operatorClass("ivfflat", "vector_cosine_ops", "vector"),
  operatorClass("ivfflat", "vector_ip_ops", "vector"),
  operatorClass("ivfflat", "vector_l2_ops", "vector", true),
];

export const vectorExtension: ExtensionEntry = {
  accessMethods: ["hnsw", "ivfflat"],
  casts: [
    ...all.map(implicit),
    ...["double precision[]", "integer[]", "numeric[]", "real[]"].flatMap((array) =>
      dense.map((type) => assignment(array, type)),
    ),
    ...dense.map((type) => assignment(type, "real[]")),
    assignment("halfvec", "sparsevec"),
    assignment("halfvec", "vector"),
    assignment("sparsevec", "halfvec"),
    assignment("sparsevec", "vector"),
    assignment("vector", "halfvec"),
    assignment("vector", "sparsevec"),
  ],
  comment: "vector data type and ivfflat and hnsw access methods",
  defaultVersion: "0.8.1",
  foreignDataWrappers: [],
  functions: [
    ...dense.map((type) => immutable("avg", [type], type, { aggregate: true })),
    ...dense.map((type) => immutable("binary_quantize", [type], "bit")),
    ...distance("cosine_distance", ...all),
    ...distance("hamming_distance", "bit"),
    ...distance("inner_product", ...all),
    ...distance("jaccard_distance", "bit"),
    ...distance("l1_distance", ...all),
    ...distance("l2_distance", ...all),
    ...all.map((type) => immutable("l2_normalize", [type], type)),
    immutable("l2_norm", ["halfvec"], "double precision"),
    immutable("l2_norm", ["sparsevec"], "double precision"),
    ...dense.map((type) => immutable("subvector", [type, "integer", "integer"], type)),
    ...dense.map((type) => immutable("sum", [type], type, { aggregate: true })),
    ...dense.map((type) => immutable("vector_dims", [type], "integer")),
    immutable("vector_norm", ["vector"], "double precision"),
  ],
  initialAccess: [],
  languages: [],
  name: "vector",
  operatorClasses: classes,
  operatorFamilies: classes.map(({ method, name }) => ({ method, name })),
  operators: [
    ...all.flatMap((type) =>
      ["<#>", "<+>", "<->", "<=>"].map((name) => operatorOf(name, type, "double precision")),
    ),
    ...["<%>", "<~>"].map((name) => operatorOf(name, "bit", "double precision")),
    ...all.flatMap((type) =>
      ["<", "<=", "<>", "=", ">", ">="].map((name) => operatorOf(name, type, "boolean")),
    ),
    ...all.flatMap((type) => ["*", "+", "-"].map((name) => operatorOf(name, type, type))),
    ...all.map((type) => operatorOf("||", type, type)),
  ],
  relations: [],
  relocatable: true,
  requires: [],
  textSearch: [],
  trusted: false,
  types: [
    dimensions("halfvec", 16_000),
    dimensions("sparsevec", 1_000_000_000),
    dimensions("vector", 16_000),
  ],
};
