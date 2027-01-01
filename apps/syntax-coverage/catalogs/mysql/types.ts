// MySQL 8.4 data types, from the Data Types chapter of the 8.4 Reference Manual: numeric, date
// and time, string, ENUM and SET, spatial and JSON. Every form is measured as a column type with
// the shared `column(...)` helper, so a probe is `CREATE TABLE cov_t (c <type>);`. Forms are the
// manual's synopses and variants, including deprecated forms the server still accepts (integer
// display width, ZEROFILL, FLOAT(M,D), UNSIGNED on FLOAT/DOUBLE/DECIMAL, YEAR(4), the BINARY,
// ASCII and UNICODE attributes); forms removed before 8.4 (YEAR(2)) are rejection probes.
import type { Item, Section } from "../../src/catalog.ts";
import { column, doc, item } from "./setup.ts";

const numericSyntax = doc("numeric-type-syntax");
const integerTypes = doc("integer-types");
const fixedPointTypes = doc("fixed-point-types");
const floatingPointTypes = doc("floating-point-types");
const bitType = doc("bit-type");
const numericAttributes = doc("numeric-type-attributes");
const dateTimeTypes = doc("datetime");
const timeType = doc("time");
const yearType = doc("year");
const fractionalSeconds = doc("fractional-seconds");
const stringSyntax = doc("string-type-syntax");
const charTypes = doc("char");
const binaryTypes = doc("binary-varbinary");
const blobTypes = doc("blob");
const enumType = doc("enum");
const setType = doc("set");
const spatialTypes = doc("spatial-type-overview");
const jsonType = doc("json");

/** A type form measured as a column type, one probe per spelling the grammar distinguishes. */
const type = (
  form: string,
  reference: string,
  types: readonly string[],
  extra: Partial<Omit<Item, "form" | "probes" | "reference">> = {},
): Item => item(form, reference, types.map(column), extra);

/** A SET definition with 65 members, one over the documented maximum of 64. */
const tooManySetMembers = `SET(${Array.from({ length: 65 }, (_, index) => `'m${index + 1}'`).join(", ")})`;

export const typeSections: Section[] = [
  {
    items: [
      type("BIT[(M)]", bitType, ["BIT", "BIT(16)"], { rejects: [column("BIT(65)")] }),
      type("TINYINT", integerTypes, ["TINYINT"]),
      type("SMALLINT", integerTypes, ["SMALLINT"]),
      type("MEDIUMINT", integerTypes, ["MEDIUMINT"]),
      type("INT", integerTypes, ["INT"]),
      type("INTEGER (synonym for INT)", integerTypes, ["INTEGER"]),
      type("BIGINT", integerTypes, ["BIGINT"]),
      type(
        "Integer display width (M) (deprecated)",
        numericAttributes,
        ["INT(11)", "TINYINT(4)", "BIGINT(20)"],
        { note: "Deprecated; the maximum display width is 255.", rejects: [column("INT(256)")] },
      ),
      type(
        "UNSIGNED and SIGNED attributes",
        numericAttributes,
        ["INT UNSIGNED", "BIGINT UNSIGNED", "INT SIGNED"],
        { note: "SIGNED has no effect: numeric types are signed by default." },
      ),
      type(
        "ZEROFILL attribute (deprecated)",
        numericAttributes,
        ["INT ZEROFILL", "INT(5) ZEROFILL"],
        {
          note: "Deprecated; specifying ZEROFILL automatically adds UNSIGNED.",
        },
      ),
      type("DECIMAL[(M[,D])]", fixedPointTypes, ["DECIMAL", "DECIMAL(10)", "DECIMAL(10,2)"], {
        rejects: [column("DECIMAL(2,3)")],
      }),
      type("DEC, NUMERIC, FIXED (synonyms for DECIMAL)", numericSyntax, [
        "DEC(10,2)",
        "NUMERIC(10,2)",
        "FIXED(10,2)",
      ]),
      type("DECIMAL UNSIGNED (deprecated)", numericAttributes, ["DECIMAL(10,2) UNSIGNED"], {
        note: "UNSIGNED is deprecated for DECIMAL and its synonyms.",
      }),
      type("FLOAT", floatingPointTypes, ["FLOAT"]),
      type("FLOAT(p)", floatingPointTypes, ["FLOAT(10)", "FLOAT(53)"], {
        note: "p only determines the storage size (FLOAT or DOUBLE); ODBC compatibility syntax.",
      }),
      type(
        "FLOAT(M,D), DOUBLE(M,D), REAL(M,D) (deprecated)",
        floatingPointTypes,
        ["FLOAT(7,4)", "DOUBLE(15,5)", "REAL(10,2)", "DOUBLE PRECISION(15,5)"],
        { note: "Nonstandard (M,D) syntax, deprecated since 8.0.17." },
      ),
      type("DOUBLE", floatingPointTypes, ["DOUBLE"]),
      type("DOUBLE PRECISION (synonym for DOUBLE)", numericSyntax, ["DOUBLE PRECISION"]),
      type("REAL (synonym for DOUBLE)", numericSyntax, ["REAL"], {
        note: "Synonym for FLOAT instead when REAL_AS_FLOAT is enabled; the pinned server excludes that mode.",
      }),
      type(
        "FLOAT and DOUBLE UNSIGNED (deprecated)",
        numericAttributes,
        ["FLOAT UNSIGNED", "DOUBLE UNSIGNED"],
        { note: "UNSIGNED is deprecated for FLOAT, DOUBLE and their synonyms." },
      ),
      type("BOOL, BOOLEAN (synonyms for TINYINT(1))", numericSyntax, ["BOOL", "BOOLEAN"]),
      type("SERIAL (alias)", numericSyntax, ["SERIAL"], {
        note: "Alias for BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE.",
      }),
    ],
    title: "Data types: numeric",
  },
  {
    items: [
      type("DATE", dateTimeTypes, ["DATE"], { rejects: [column("DATE(6)")] }),
      type("TIME", timeType, ["TIME"]),
      type("TIME(fsp)", fractionalSeconds, ["TIME(3)", "TIME(6)"], {
        rejects: [column("TIME(7)")],
      }),
      type("DATETIME", dateTimeTypes, ["DATETIME"]),
      type("DATETIME(fsp)", fractionalSeconds, ["DATETIME(3)", "DATETIME(6)"], {
        rejects: [column("DATETIME(7)")],
      }),
      type("TIMESTAMP", dateTimeTypes, ["TIMESTAMP"]),
      type("TIMESTAMP(fsp)", fractionalSeconds, ["TIMESTAMP(2)", "TIMESTAMP(6)"]),
      type("YEAR", yearType, ["YEAR"], { rejects: [column("YEAR(2)")] }),
      type("YEAR(4) (deprecated display width)", yearType, ["YEAR(4)"], {
        note: "Deprecated since 8.0.19; YEAR without a display width has the same meaning.",
      }),
    ],
    title: "Data types: date and time",
  },
  {
    items: [
      type("CHAR[(M)]", charTypes, ["CHAR", "CHAR(10)", "CHAR(0)", "CHARACTER(10)"], {
        note: "M defaults to 1 and ranges to 255; CHAR(0) is permitted; CHAR is shorthand for CHARACTER.",
        rejects: [column("CHAR(256)")],
      }),
      type("VARCHAR(M)", charTypes, ["VARCHAR(20)", "CHARACTER VARYING(20)"], {
        note: "M is required; VARCHAR is shorthand for CHARACTER VARYING.",
        rejects: [column("VARCHAR")],
      }),
      type("NATIONAL CHAR, NCHAR", stringSyntax, ["NATIONAL CHAR(10)", "NCHAR(10)"], {
        note: "Standard SQL national character type; MySQL uses utf8mb3.",
      }),
      type("NATIONAL VARCHAR, NVARCHAR", stringSyntax, ["NATIONAL VARCHAR(20)", "NVARCHAR(20)"], {
        note: "Standard SQL national character type; MySQL uses utf8mb3.",
      }),
      type("BINARY[(M)]", binaryTypes, ["BINARY", "BINARY(10)"], {
        note: "M defaults to 1; the length is in bytes, not characters.",
      }),
      type("VARBINARY(M)", binaryTypes, ["VARBINARY(20)"], { rejects: [column("VARBINARY")] }),
      type("CHAR BYTE (alias for BINARY)", stringSyntax, ["CHAR BYTE"]),
      type("TINYBLOB", blobTypes, ["TINYBLOB"]),
      type("BLOB[(M)]", stringSyntax, ["BLOB", "BLOB(100)"], {
        note: "M creates the smallest BLOB type large enough for M bytes.",
      }),
      type("MEDIUMBLOB", blobTypes, ["MEDIUMBLOB"]),
      type("LONGBLOB", blobTypes, ["LONGBLOB"]),
      type("TINYTEXT", blobTypes, ["TINYTEXT"]),
      type("TEXT[(M)]", stringSyntax, ["TEXT", "TEXT(100)"], {
        note: "M creates the smallest TEXT type large enough for M characters.",
      }),
      type("MEDIUMTEXT", blobTypes, ["MEDIUMTEXT"]),
      type("LONGTEXT", blobTypes, ["LONGTEXT"]),
      type("LONG, LONG VARCHAR (aliases for MEDIUMTEXT)", blobTypes, ["LONG", "LONG VARCHAR"]),
      type("ENUM(...)", enumType, [
        "ENUM('a','b','c')",
        "ENUM('x-small', 'small', 'medium', 'large', 'x-large')",
      ]),
      type("SET(...)", setType, ["SET('a','b','c')"], {
        note: "A SET column can have at most 64 distinct members; duplicates error in strict mode.",
        rejects: [column("SET('a','a')"), column(tooManySetMembers)],
      }),
      type("CHARACTER SET charset_name, CHARSET", stringSyntax, [
        "VARCHAR(20) CHARACTER SET utf8mb4",
        "VARCHAR(20) CHARSET utf8mb4",
        "TEXT CHARACTER SET latin1",
      ]),
      type("COLLATE collation_name", stringSyntax, [
        "TEXT CHARACTER SET latin1 COLLATE latin1_general_cs",
        "VARCHAR(20) COLLATE utf8mb4_bin",
      ]),
      type(
        "CHARACTER SET binary",
        stringSyntax,
        ["VARCHAR(10) CHARACTER SET binary", "TEXT CHARACTER SET binary"],
        {
          note: "CHAR becomes BINARY, VARCHAR becomes VARBINARY, TEXT becomes BLOB; ENUM and SET are created as declared.",
        },
      ),
      type("BINARY attribute (deprecated)", stringSyntax, ["VARCHAR(10) BINARY", "TEXT BINARY"], {
        note: "Deprecated in 8.4; shorthand for the _bin collation of the column character set.",
      }),
      type(
        "ASCII and UNICODE attributes (deprecated)",
        stringSyntax,
        ["VARCHAR(10) ASCII", "VARCHAR(10) UNICODE"],
        {
          note: "Deprecated; ASCII is shorthand for CHARACTER SET latin1, UNICODE for CHARACTER SET ucs2.",
        },
      ),
    ],
    title: "Data types: string, ENUM and SET",
  },
  {
    items: [
      type("GEOMETRY", spatialTypes, ["GEOMETRY"], { rejects: [column("GEOMETRY(10)")] }),
      type("POINT", spatialTypes, ["POINT"]),
      type("LINESTRING", spatialTypes, ["LINESTRING"]),
      type("POLYGON", spatialTypes, ["POLYGON"]),
      type("MULTIPOINT", spatialTypes, ["MULTIPOINT"]),
      type("MULTILINESTRING", spatialTypes, ["MULTILINESTRING"]),
      type("MULTIPOLYGON", spatialTypes, ["MULTIPOLYGON"]),
      type("GEOMETRYCOLLECTION", spatialTypes, ["GEOMETRYCOLLECTION"]),
      type("SRID attribute", spatialTypes, ["POINT SRID 0", "GEOMETRY NOT NULL SRID 4326"], {
        note: "Makes the column SRID-restricted; InnoDB permits Cartesian and geographic SRSs.",
      }),
      type("JSON", jsonType, ["JSON"]),
    ],
    title: "Data types: spatial and JSON",
  },
];
