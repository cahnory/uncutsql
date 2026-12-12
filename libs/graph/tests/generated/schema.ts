// Generated from the SQL schema. Do not edit.
import type { GraphSchema } from "../../src/index.ts";

export const schema = {
  "tables": {
    "users": {
      "columns": {
        "id": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true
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
          "update": true
        },
        "user_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true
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
          "update": true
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
          "update": true
        },
        "post_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true
        },
        "user_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true
        },
        "parent_id": {
          "insert": "optional",
          "nullable": true,
          "type": "integer",
          "update": true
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
