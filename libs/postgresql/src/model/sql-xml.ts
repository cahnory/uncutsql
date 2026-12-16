// What PostgreSQL makes of the SQL/XML forms when it types them (ADR 0057 Decision 9.2,
// parse_expr.c `transformXmlExpr` and `transformXmlSerialize`, parse_clause.c
// `transformRangeTableFunc`): the type of each form, and the refusals in its words. A type the
// dialect does not know is never refused.
import { Result } from "effect";

import type { Expression } from "../codecs/expression/types.ts";
import type { XmlTable } from "../codecs/query/types.ts";
import { toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import type { JsonTyping } from "./sql-json.ts";
import { lacksAssignment, lacksImplicit, typeLabel } from "./type-resolution.ts";
import type { Typed } from "./type-resolution.ts";

const named = (name: string): DataType => ({ name }) as DataType;
const xml = named("xml");
const text = named("text");

/** The tags of the SQL/XML nodes that have a type of their own. */
export const xmlTags: ReadonlySet<string> = new Set([
  "XmlConcatCall",
  "XmlElementCall",
  "XmlForestCall",
  "XmlParseCall",
  "XmlPiCall",
  "XmlRootCall",
  "XmlSerializeCall",
]);

/** The column name PostgreSQL gives a SQL/XML call (`FigureColname`), by node tag. */
export const xmlColumnNames: Readonly<Record<string, string | undefined>> = {
  XmlConcatCall: "xmlconcat",
  XmlElementCall: "xmlelement",
  XmlForestCall: "xmlforest",
  XmlParseCall: "xmlparse",
  XmlPiCall: "xmlpi",
  XmlRootCall: "xmlroot",
  XmlSerializeCall: "xmlserialize",
};

/** The checks the SQL/XML forms share. */
const xmlChecks = (typing: JsonTyping) => {
  const { problem, typeOf } = typing;
  /** `argument of what must be type target`: the value is assigned to the type (`coerce_to_specific_type`). */
  const need = (what: string, value: Expression, target: DataType) => {
    const type = typeOf(value);
    if (type !== undefined && lacksAssignment(type, target)) {
      problem({
        code: "IncompatibleChange",
        message: `argument of ${what} must be type ${typeLabel(target)}, not type ${typeLabel(type)}`,
      });
    }
  };
  const refuse = (message: string) => problem({ code: "IncompatibleChange", message });
  return { need, refuse };
};

/** The name of an unnamed attribute: the column it reads. */
const columnOf = (value: Expression): string | undefined =>
  value._tag === "ColumnReference" ? value.column : undefined;

/** The type of a SQL/XML call, with the refusals PostgreSQL makes of it. */
export const xmlType = (expression: Expression, typing: JsonTyping): Typed => {
  const { typeOf } = typing;
  const { need, refuse } = xmlChecks(typing);
  switch (expression._tag) {
    case "XmlElementCall": {
      const seen = new Set<string>();
      for (const item of expression.attributes ?? []) {
        typeOf(item.expression);
        const name = item.name ?? columnOf(item.expression);
        if (name === undefined) {
          refuse("unnamed XML attribute value must be a column reference");
        } else if (seen.has(name)) {
          refuse(`XML attribute name "${name}" appears more than once`);
        } else {
          seen.add(name);
        }
      }
      for (const item of expression.content ?? []) {
        typeOf(item);
      }
      return xml;
    }
    case "XmlForestCall": {
      for (const item of expression.items) {
        typeOf(item.expression);
        if (item.name === undefined && columnOf(item.expression) === undefined) {
          refuse("unnamed XML element value must be a column reference");
        }
      }
      return xml;
    }
    case "XmlConcatCall": {
      for (const item of expression.arguments) {
        need("XMLCONCAT", item, xml);
      }
      return xml;
    }
    case "XmlPiCall": {
      if (expression.content !== undefined) {
        need("XMLPI", expression.content, text);
      }
      return xml;
    }
    case "XmlRootCall": {
      need("XMLROOT", expression.xml, xml);
      if (expression.version !== "NO VALUE") {
        need("XMLROOT", expression.version, text);
      }
      return xml;
    }
    case "XmlParseCall": {
      need("XMLPARSE", expression.expression, text);
      return xml;
    }
    case "XmlSerializeCall": {
      need("XMLSERIALIZE", expression.expression, xml);
      const found = toDataType(expression.type);
      const target = Result.isSuccess(found) ? found.success : undefined;
      if (target !== undefined && lacksImplicit(text, target)) {
        refuse(`cannot cast XMLSERIALIZE result to ${typeLabel(target)}`);
      }
      return target;
    }
    default: {
      return undefined;
    }
  }
};

/** What `IS DOCUMENT` refuses of its operand's type. */
export const checkIsDocument = (value: Expression, typing: JsonTyping): void =>
  xmlChecks(typing).need("IS DOCUMENT", value, xml);

/**
 * The columns of an `XMLTABLE`, named as written and typed by their `COLUMNS` clause (`FOR
 * ORDINALITY` is `integer`, a value column the type written), with the refusals PostgreSQL makes
 * of the table.
 */
export const xmlTableColumns = (
  item: XmlTable,
  typing: JsonTyping,
): readonly (readonly [name: string, type: Typed])[] => {
  const { typeOf } = typing;
  const { need, refuse } = xmlChecks(typing);
  need("XMLTABLE", item.passing, xml);
  typeOf(item.path);
  const seenNames = new Set<string>();
  let defaults = 0;
  for (const namespace of item.namespaces ?? []) {
    need("XMLNAMESPACES", namespace.uri, text);
    if (namespace.name === undefined) {
      defaults += 1;
      if (defaults > 1) {
        refuse("only one default namespace is allowed");
      }
    } else if (seenNames.has(namespace.name)) {
      refuse(`namespace name "${namespace.name}" is not unique`);
    } else {
      seenNames.add(namespace.name);
    }
  }
  let ordinality = 0;
  const columns: (readonly [string, Typed])[] = [];
  for (const column of item.columns) {
    if (column._tag === "XmlTableOrdinalityColumn") {
      ordinality += 1;
      if (ordinality > 1) {
        refuse("only one FOR ORDINALITY column is allowed");
      }
      columns.push([column.name, named("integer")]);
      continue;
    }
    const found = toDataType(column.type);
    const type: Typed = Result.isSuccess(found) ? found.success : undefined;
    let path = false;
    let withDefault = false;
    let nullability = false;
    for (const option of column.options ?? []) {
      switch (option.kind) {
        case "PATH": {
          if (path) {
            refuse("only one PATH value per column is allowed");
          }
          path = true;
          need("XMLTABLE", option.value, text);
          break;
        }
        case "DEFAULT": {
          if (withDefault) {
            refuse("only one DEFAULT value is allowed");
          }
          withDefault = true;
          if (type === undefined) {
            typeOf(option.value);
          } else {
            need("XMLTABLE", option.value, type);
          }
          break;
        }
        case "NOT NULL":
        case "NULL": {
          if (nullability) {
            refuse(
              `conflicting or redundant NULL / NOT NULL declarations for column "${column.name}"`,
            );
          }
          nullability = true;
          break;
        }
        default: {
          typeOf(option.value);
          refuse(`unrecognized column option "${option.name}"`);
        }
      }
    }
    columns.push([column.name, type]);
  }
  return columns;
};
