// Generated from the SQL schema. Do not edit.
import type { GraphSchema } from "../../src/index.ts";

export const schema = {
  "dialect": "sqlite",
  "tables": {
    "users": {
      "columns": {
        "id": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "email": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true
        },
        "first_name": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true
        },
        "nickname": {
          "insert": "optional",
          "nullable": true,
          "type": "text",
          "update": true
        }
      },
      "keys": [
        [
          "id"
        ],
        [
          "email"
        ]
      ],
      "relations": {
        "posts": {
          "cardinality": "many",
          "foreignKey": "target",
          "nullable": false,
          "on": [
            [
              "id",
              "user_id"
            ]
          ],
          "table": "posts"
        },
        "comments": {
          "cardinality": "many",
          "foreignKey": "target",
          "nullable": false,
          "on": [
            [
              "id",
              "user_id"
            ]
          ],
          "table": "comments"
        }
      }
    },
    "posts": {
      "columns": {
        "id": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "user_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "content": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true
        },
        "likes": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "slug": {
          "insert": "forbidden",
          "nullable": true,
          "type": "text",
          "update": false
        }
      },
      "keys": [
        [
          "id"
        ]
      ],
      "relations": {
        "author": {
          "cardinality": "one",
          "foreignKey": "local",
          "nullable": false,
          "on": [
            [
              "user_id",
              "id"
            ]
          ],
          "table": "users"
        },
        "comments": {
          "cardinality": "many",
          "foreignKey": "target",
          "nullable": false,
          "on": [
            [
              "id",
              "post_id"
            ]
          ],
          "table": "comments"
        }
      }
    },
    "comments": {
      "columns": {
        "id": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "post_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "user_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "parent_id": {
          "insert": "optional",
          "nullable": true,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "message": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true
        }
      },
      "keys": [
        [
          "id"
        ]
      ],
      "relations": {
        "post": {
          "cardinality": "one",
          "foreignKey": "local",
          "nullable": false,
          "on": [
            [
              "post_id",
              "id"
            ]
          ],
          "table": "posts"
        },
        "author": {
          "cardinality": "one",
          "foreignKey": "local",
          "nullable": false,
          "on": [
            [
              "user_id",
              "id"
            ]
          ],
          "table": "users"
        },
        "parent": {
          "cardinality": "one",
          "foreignKey": "local",
          "nullable": true,
          "on": [
            [
              "parent_id",
              "id"
            ]
          ],
          "table": "comments"
        },
        "comments": {
          "cardinality": "many",
          "foreignKey": "target",
          "nullable": false,
          "on": [
            [
              "id",
              "parent_id"
            ]
          ],
          "table": "comments"
        }
      }
    }
  }
} as const satisfies GraphSchema;
