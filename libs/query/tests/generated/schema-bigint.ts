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
          "wide": true,
          "read": {
            "as": "bigint",
            "brand": "[\"column\",null,\"main\",null,\"users\",\"id\"]"
          }
        },
        "email": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true,
          "read": {
            "as": "string"
          }
        },
        "first_name": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true,
          "read": {
            "as": "string"
          }
        },
        "nickname": {
          "insert": "optional",
          "nullable": true,
          "type": "text",
          "update": true,
          "read": {
            "as": "string"
          }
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
          "wide": true,
          "read": {
            "as": "bigint",
            "brand": "[\"column\",null,\"main\",null,\"posts\",\"id\"]"
          }
        },
        "user_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true,
          "read": {
            "as": "bigint",
            "brand": "[\"column\",null,\"main\",null,\"users\",\"id\"]"
          }
        },
        "content": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true,
          "read": {
            "as": "string"
          }
        },
        "likes": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true,
          "read": {
            "as": "bigint"
          }
        },
        "slug": {
          "insert": "forbidden",
          "nullable": true,
          "type": "text",
          "update": false,
          "read": {
            "as": "string"
          }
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
          "wide": true,
          "read": {
            "as": "bigint",
            "brand": "[\"column\",null,\"main\",null,\"comments\",\"id\"]"
          }
        },
        "post_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true,
          "read": {
            "as": "bigint",
            "brand": "[\"column\",null,\"main\",null,\"posts\",\"id\"]"
          }
        },
        "user_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true,
          "read": {
            "as": "bigint",
            "brand": "[\"column\",null,\"main\",null,\"users\",\"id\"]"
          }
        },
        "parent_id": {
          "insert": "optional",
          "nullable": true,
          "type": "integer",
          "update": true,
          "wide": true,
          "read": {
            "as": "bigint",
            "brand": "[\"column\",null,\"main\",null,\"comments\",\"id\"]"
          }
        },
        "message": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true,
          "read": {
            "as": "string"
          }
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
