CREATE TABLE users (id integer PRIMARY KEY);
CREATE TABLE p (user_id integer REFERENCES users (uid));
