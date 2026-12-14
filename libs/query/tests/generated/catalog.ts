// Generated from the SQL schema. Do not edit.
import type { GraphSchema } from "../../src/index.ts";

export const schema = {
  "dialect": "sqlite",
  "tables": {
    "events": {
      "columns": {
        "name": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true
        },
        "amount": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        }
      },
      "keys": [],
      "relations": {}
    }
  }
} as const satisfies GraphSchema;
