CREATE SCHEMA nested;

CREATE TABLE nested.documents (
  id INTEGER PRIMARY KEY,
  tags VARCHAR[] DEFAULT ['a', 'b'],
  matrix DOUBLE[3][],
  point STRUCT(x DOUBLE, y DOUBLE) NOT NULL DEFAULT {'x': 0, 'y': 0},
  attributes MAP(VARCHAR, INTEGER[]) DEFAULT MAP {'k': [1, 2]},
  "value" UNION(num INTEGER, str VARCHAR),
  status ENUM('draft', 'published', '') DEFAULT 'draft',
  deep STRUCT("key" VARCHAR, items STRUCT(n INTEGER, m MAP(VARCHAR, UNION(i INTEGER, s VARCHAR[])))[]),
  fixed INTEGER[2] DEFAULT [1, 2],
  total INTEGER GENERATED ALWAYS AS (len(tags)) VIRTUAL,
  CHECK (len(tags) < 10)
);
