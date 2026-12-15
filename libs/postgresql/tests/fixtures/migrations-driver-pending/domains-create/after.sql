CREATE TABLE existing (id integer PRIMARY KEY);
CREATE TYPE mood AS ENUM ('sad', 'ok');
CREATE DOMAIN positive AS integer CONSTRAINT positive_only CHECK (VALUE > 0);
CREATE DOMAIN small_positive AS positive DEFAULT 1 NOT NULL CHECK (VALUE < 100);
CREATE DOMAIN feeling AS mood DEFAULT 'ok';
CREATE TABLE reading (id integer PRIMARY KEY, amount small_positive, feel feeling);
