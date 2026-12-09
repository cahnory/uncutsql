CREATE TABLE accounts (id bigint PRIMARY KEY, deleted_at timestamptz);
CREATE TABLE sessions (id bigint PRIMARY KEY, account_id bigint NOT NULL, token text, expires_at timestamptz NOT NULL);
CREATE TABLE api_keys (id bigint PRIMARY KEY, account_id bigint NOT NULL, revoked boolean);
