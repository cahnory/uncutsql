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
    },
    "accounts": {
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
        "name": {
          "insert": "required",
          "nullable": false,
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
        "profiles": {
          "cardinality": "one",
          "foreignKey": "target",
          "nullable": true,
          "on": [
            [
              "id",
              "account_id"
            ]
          ],
          "table": "profiles"
        },
        "articles": {
          "cardinality": "many",
          "foreignKey": "target",
          "nullable": false,
          "on": [
            [
              "id",
              "account_id"
            ]
          ],
          "table": "articles"
        }
      }
    },
    "profiles": {
      "columns": {
        "account_id": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "bio": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true
        }
      },
      "keys": [
        [
          "account_id"
        ]
      ],
      "relations": {
        "account": {
          "cardinality": "one",
          "foreignKey": "local",
          "nullable": false,
          "on": [
            [
              "account_id",
              "id"
            ]
          ],
          "table": "accounts"
        }
      }
    },
    "categories": {
      "columns": {
        "id": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "name": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true
        }
      },
      "keys": [
        [
          "id"
        ],
        [
          "name"
        ]
      ],
      "relations": {
        "articles": {
          "cardinality": "many",
          "foreignKey": "target",
          "nullable": false,
          "on": [
            [
              "id",
              "category_id"
            ]
          ],
          "table": "articles"
        }
      }
    },
    "articles": {
      "columns": {
        "id": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "account_id": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "category_id": {
          "insert": "optional",
          "nullable": true,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "title": {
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
        "author": {
          "cardinality": "one",
          "foreignKey": "local",
          "nullable": false,
          "on": [
            [
              "account_id",
              "id"
            ]
          ],
          "table": "accounts"
        },
        "category": {
          "cardinality": "one",
          "foreignKey": "local",
          "nullable": true,
          "on": [
            [
              "category_id",
              "id"
            ]
          ],
          "table": "categories"
        }
      }
    },
    "documents": {
      "columns": {
        "id": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "body": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true
        },
        "version": {
          "insert": "required",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        }
      },
      "keys": [
        [
          "id"
        ]
      ],
      "relations": {}
    },
    "jobs": {
      "columns": {
        "id": {
          "insert": "optional",
          "nullable": false,
          "type": "integer",
          "update": true,
          "wide": true
        },
        "payload": {
          "insert": "required",
          "nullable": false,
          "type": "text",
          "update": true
        },
        "done_at": {
          "insert": "optional",
          "nullable": true,
          "type": "text",
          "update": true
        }
      },
      "keys": [
        [
          "id"
        ]
      ],
      "relations": {}
    }
  }
} as const satisfies GraphSchema;
