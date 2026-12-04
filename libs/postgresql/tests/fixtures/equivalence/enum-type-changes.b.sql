CREATE TYPE mood_new AS ENUM ('b');
CREATE TABLE t (m mood_new, n mood_new CHECK (n <> 'b'));
