-- Operator classes: built-in classes after COLLATE and before the ordering, qualified by
-- pg_catalog or not, default ones (normalized away in the model) and non-default ones.
CREATE TABLE accounts (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  email character varying(320),
  handle text,
  code character(4),
  data jsonb,
  tags text[],
  seen_at timestamp
);
CREATE INDEX accounts_workspace ON accounts USING btree (workspace_id uuid_ops, seen_at timestamp_ops DESC);
CREATE INDEX accounts_email ON accounts (email text_ops);
CREATE INDEX accounts_email_prefix ON accounts (email varchar_pattern_ops);
CREATE INDEX accounts_handle_prefix ON accounts (lower(handle) pg_catalog.text_pattern_ops);
CREATE INDEX accounts_handle_c ON accounts (handle COLLATE "C" text_pattern_ops DESC NULLS LAST);
CREATE INDEX accounts_code ON accounts (code bpchar_pattern_ops);
CREATE INDEX accounts_data ON accounts USING gin (data jsonb_path_ops);
CREATE INDEX accounts_data_default ON accounts USING gin (data jsonb_ops);
CREATE INDEX accounts_tags ON accounts USING gin (tags array_ops);
CREATE INDEX accounts_handle_hash ON accounts USING hash ((handle || '') text_ops);
CREATE INDEX accounts_handle_trim ON accounts ((handle || '') bpchar_ops);
CREATE INDEX accounts_seen ON accounts USING brin (seen_at timestamp_minmax_multi_ops);
CREATE INDEX accounts_handle_sp ON accounts USING spgist (handle text_ops);
