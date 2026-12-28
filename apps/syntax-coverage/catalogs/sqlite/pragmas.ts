// PRAGMA (https://sqlite.org/pragma.html): the statement shapes, then one form per documented
// pragma that is neither deprecated (struck through in the list) nor debug-only.
import type { Item, Section } from "../../src/catalog.ts";
import { attached, parent, tables } from "./setup.ts";

const pragmaDoc = "https://sqlite.org/pragma.html";

export const pragmaStatement: Section = {
  items: [
    { form: "PRAGMA name", probes: ["PRAGMA user_version;"], reference: `${pragmaDoc}#syntax` },
    {
      form: "PRAGMA schema.name",
      oneDocument: true,
      probes: ["PRAGMA aux.user_version;"],
      reference: `${pragmaDoc}#syntax`,
      setup: attached,
    },
    {
      form: "PRAGMA name = value",
      probes: ["PRAGMA user_version = 7;"],
      reference: `${pragmaDoc}#syntax`,
    },
    {
      form: "PRAGMA name(value)",
      probes: ["PRAGMA user_version(7);"],
      reference: `${pragmaDoc}#syntax`,
    },
    {
      form: "Pragma value: signed number",
      probes: [
        "PRAGMA user_version = -3;",
        "PRAGMA user_version = +3;",
        "PRAGMA user_version(-4);",
      ],
      reference: "https://sqlite.org/syntax/pragma-value.html",
      rejects: [
        "PRAGMA user_version = 1 + 1;",
        "PRAGMA user_version = 1, 2;",
        "PRAGMA user_version();",
      ],
    },
    {
      form: "Pragma value: name or keyword",
      probes: [
        "PRAGMA automatic_index = ON;",
        "PRAGMA automatic_index = off;",
        "PRAGMA automatic_index = yes;",
        "PRAGMA automatic_index = FALSE;",
        "PRAGMA journal_mode = DELETE;",
        "PRAGMA temp_store = DEFAULT;",
      ],
      reference: "https://sqlite.org/syntax/pragma-value.html",
    },
    {
      form: "Pragma value: string literal",
      probes: ["PRAGMA encoding = 'UTF-8';", "PRAGMA automatic_index = 'on';"],
      reference: "https://sqlite.org/syntax/pragma-value.html",
    },
  ],
  title: "PRAGMA statement",
};

/** One documented pragma: its query, set, argument and schema-prefixed forms. */
const pragma = (name: string, probes: string[], setup?: string): Item => ({
  form: `PRAGMA ${name}`,
  probes,
  reference: `${pragmaDoc}#pragma_${name}`,
  ...(setup === undefined ? {} : { setup }),
});

const withFk = `${parent}\nCREATE TABLE ch(pid REFERENCES p(id));\nCREATE INDEX ch_pid ON ch(pid);`;

export const pragmas: Section = {
  items: [
    pragma("analysis_limit", ["PRAGMA analysis_limit;", "PRAGMA analysis_limit = 100;"]),
    pragma("application_id", [
      "PRAGMA application_id;",
      "PRAGMA application_id = 1234;",
      "PRAGMA main.application_id;",
      "PRAGMA main.application_id = 5678;",
    ]),
    pragma("auto_vacuum", [
      "PRAGMA auto_vacuum;",
      "PRAGMA auto_vacuum = INCREMENTAL;",
      "PRAGMA auto_vacuum = 0;",
      "PRAGMA main.auto_vacuum;",
      "PRAGMA main.auto_vacuum = FULL;",
    ]),
    pragma("automatic_index", ["PRAGMA automatic_index;", "PRAGMA automatic_index = 1;"]),
    pragma("busy_timeout", ["PRAGMA busy_timeout;", "PRAGMA busy_timeout = 1000;"]),
    pragma("cache_size", [
      "PRAGMA cache_size;",
      "PRAGMA cache_size = 500;",
      "PRAGMA cache_size = -2000;",
      "PRAGMA main.cache_size;",
      "PRAGMA main.cache_size = 600;",
    ]),
    pragma("cache_spill", [
      "PRAGMA cache_spill;",
      "PRAGMA cache_spill = true;",
      "PRAGMA main.cache_spill = 100;",
    ]),
    pragma("cell_size_check", ["PRAGMA cell_size_check;", "PRAGMA cell_size_check = on;"]),
    pragma("checkpoint_fullfsync", [
      "PRAGMA checkpoint_fullfsync;",
      "PRAGMA checkpoint_fullfsync = 1;",
    ]),
    pragma("collation_list", ["PRAGMA collation_list;"]),
    pragma("compile_options", ["PRAGMA compile_options;"]),
    pragma("data_version", ["PRAGMA data_version;", "PRAGMA main.data_version;"]),
    pragma("database_list", ["PRAGMA database_list;"]),
    pragma("defer_foreign_keys", [
      "PRAGMA defer_foreign_keys;",
      "PRAGMA defer_foreign_keys = true;",
    ]),
    pragma("encoding", ["PRAGMA encoding;", "PRAGMA encoding = 'UTF-16le';"]),
    pragma(
      "foreign_key_check",
      [
        "PRAGMA foreign_key_check;",
        "PRAGMA main.foreign_key_check;",
        "PRAGMA foreign_key_check(ch);",
        "PRAGMA main.foreign_key_check(ch);",
      ],
      withFk,
    ),
    pragma(
      "foreign_key_list",
      ["PRAGMA foreign_key_list(ch);", "PRAGMA main.foreign_key_list(ch);"],
      withFk,
    ),
    pragma("foreign_keys", ["PRAGMA foreign_keys;", "PRAGMA foreign_keys = ON;"]),
    pragma("freelist_count", ["PRAGMA freelist_count;", "PRAGMA main.freelist_count;"]),
    pragma("fullfsync", ["PRAGMA fullfsync;", "PRAGMA fullfsync = 0;"]),
    pragma("function_list", ["PRAGMA function_list;"]),
    pragma("hard_heap_limit", ["PRAGMA hard_heap_limit;", "PRAGMA hard_heap_limit = 0;"]),
    pragma("ignore_check_constraints", [
      "PRAGMA ignore_check_constraints;",
      "PRAGMA ignore_check_constraints = no;",
    ]),
    pragma("incremental_vacuum", [
      "PRAGMA incremental_vacuum;",
      "PRAGMA incremental_vacuum(10);",
      "PRAGMA main.incremental_vacuum;",
      "PRAGMA main.incremental_vacuum(10);",
    ]),
    pragma("index_info", ["PRAGMA index_info(t_a);", "PRAGMA main.index_info(t_a);"], tables),
    pragma("index_list", ["PRAGMA index_list(t);", "PRAGMA main.index_list(t);"], tables),
    pragma("index_xinfo", ["PRAGMA index_xinfo(t_a);", "PRAGMA main.index_xinfo(t_a);"], tables),
    pragma(
      "integrity_check",
      [
        "PRAGMA integrity_check;",
        "PRAGMA integrity_check(10);",
        "PRAGMA integrity_check(t);",
        "PRAGMA main.integrity_check;",
        "PRAGMA main.integrity_check(t);",
      ],
      tables,
    ),
    pragma("journal_mode", [
      "PRAGMA journal_mode;",
      "PRAGMA journal_mode = MEMORY;",
      "PRAGMA main.journal_mode;",
      "PRAGMA main.journal_mode = OFF;",
    ]),
    pragma("journal_size_limit", [
      "PRAGMA journal_size_limit;",
      "PRAGMA journal_size_limit = 1048576;",
      "PRAGMA main.journal_size_limit;",
      "PRAGMA main.journal_size_limit = -1;",
    ]),
    pragma("legacy_alter_table", [
      "PRAGMA legacy_alter_table;",
      "PRAGMA legacy_alter_table = OFF;",
    ]),
    {
      ...pragma("legacy_file_format", ["PRAGMA legacy_file_format;"]),
      note: "A no-op kept for compatibility; this build does not list it in pragma_list.",
    },
    pragma("locking_mode", [
      "PRAGMA locking_mode;",
      "PRAGMA locking_mode = EXCLUSIVE;",
      "PRAGMA main.locking_mode;",
      "PRAGMA main.locking_mode = NORMAL;",
    ]),
    pragma("max_page_count", [
      "PRAGMA max_page_count;",
      "PRAGMA max_page_count = 100000;",
      "PRAGMA main.max_page_count;",
      "PRAGMA main.max_page_count = 200000;",
    ]),
    pragma("mmap_size", [
      "PRAGMA mmap_size;",
      "PRAGMA mmap_size = 0;",
      "PRAGMA main.mmap_size;",
      "PRAGMA main.mmap_size = 268435456;",
    ]),
    pragma("module_list", ["PRAGMA module_list;"]),
    pragma("optimize", [
      "PRAGMA optimize;",
      "PRAGMA optimize(0x10002);",
      "PRAGMA main.optimize;",
      "PRAGMA main.optimize(0xfffe);",
    ]),
    pragma("page_count", ["PRAGMA page_count;", "PRAGMA main.page_count;"]),
    pragma("page_size", [
      "PRAGMA page_size;",
      "PRAGMA page_size = 8192;",
      "PRAGMA main.page_size;",
      "PRAGMA main.page_size = 4096;",
    ]),
    pragma("pragma_list", ["PRAGMA pragma_list;"]),
    pragma("query_only", ["PRAGMA query_only;", "PRAGMA query_only = 0;"]),
    pragma(
      "quick_check",
      [
        "PRAGMA quick_check;",
        "PRAGMA quick_check(10);",
        "PRAGMA quick_check(t);",
        "PRAGMA main.quick_check;",
        "PRAGMA main.quick_check(t);",
      ],
      tables,
    ),
    pragma("read_uncommitted", ["PRAGMA read_uncommitted;", "PRAGMA read_uncommitted = true;"]),
    pragma("recursive_triggers", ["PRAGMA recursive_triggers;", "PRAGMA recursive_triggers = ON;"]),
    pragma("reverse_unordered_selects", [
      "PRAGMA reverse_unordered_selects;",
      "PRAGMA reverse_unordered_selects = 1;",
    ]),
    pragma("schema_version", [
      "PRAGMA schema_version;",
      "PRAGMA schema_version = 10;",
      "PRAGMA main.schema_version;",
      "PRAGMA main.schema_version = 11;",
    ]),
    pragma("secure_delete", [
      "PRAGMA secure_delete;",
      "PRAGMA secure_delete = FAST;",
      "PRAGMA main.secure_delete;",
      "PRAGMA main.secure_delete = true;",
    ]),
    pragma("shrink_memory", ["PRAGMA shrink_memory;"]),
    pragma("soft_heap_limit", ["PRAGMA soft_heap_limit;", "PRAGMA soft_heap_limit = 1000000;"]),
    pragma("stats", ["PRAGMA stats;"]),
    pragma("synchronous", [
      "PRAGMA synchronous;",
      "PRAGMA synchronous = NORMAL;",
      "PRAGMA main.synchronous;",
      "PRAGMA main.synchronous = 3;",
    ]),
    pragma(
      "table_info",
      ["PRAGMA table_info(t);", "PRAGMA main.table_info(t);", "PRAGMA table_info('t');"],
      tables,
    ),
    pragma(
      "table_list",
      [
        "PRAGMA table_list;",
        "PRAGMA main.table_list;",
        "PRAGMA table_list(t);",
        "PRAGMA main.table_list(t);",
      ],
      tables,
    ),
    pragma("table_xinfo", ["PRAGMA table_xinfo(t);", "PRAGMA main.table_xinfo(t);"], tables),
    pragma("temp_store", [
      "PRAGMA temp_store;",
      "PRAGMA temp_store = MEMORY;",
      "PRAGMA temp_store = 1;",
    ]),
    pragma("threads", ["PRAGMA threads;", "PRAGMA threads = 2;"]),
    pragma("trusted_schema", ["PRAGMA trusted_schema;", "PRAGMA trusted_schema = OFF;"]),
    pragma("user_version", ["PRAGMA main.user_version;", "PRAGMA main.user_version = 3;"]),
    pragma("wal_autocheckpoint", [
      "PRAGMA wal_autocheckpoint;",
      "PRAGMA wal_autocheckpoint = 1000;",
    ]),
    pragma("wal_checkpoint", [
      "PRAGMA wal_checkpoint;",
      "PRAGMA wal_checkpoint(PASSIVE);",
      "PRAGMA wal_checkpoint(FULL);",
      "PRAGMA wal_checkpoint(RESTART);",
      "PRAGMA wal_checkpoint(TRUNCATE);",
      "PRAGMA wal_checkpoint(NOOP);",
      "PRAGMA main.wal_checkpoint;",
      "PRAGMA main.wal_checkpoint(PASSIVE);",
    ]),
    pragma("writable_schema", [
      "PRAGMA writable_schema;",
      "PRAGMA writable_schema = ON;",
      "PRAGMA writable_schema = RESET;",
    ]),
  ],
  title: "Pragmas",
};
