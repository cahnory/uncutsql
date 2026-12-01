-- Index access methods: the six built-in methods, btree written or not, in any case.
CREATE TABLE events (
  id integer PRIMARY KEY,
  code text NOT NULL,
  payload jsonb,
  tags integer[],
  lo integer,
  hi integer,
  created_at timestamp with time zone
);
CREATE INDEX events_code ON events USING btree (code DESC NULLS LAST, id);
CREATE UNIQUE INDEX events_code_id ON public.events USING BTREE (code, id) WHERE lo > 0;
CREATE INDEX events_code_hash ON events USING hash (code);
CREATE INDEX events_payload ON events USING gin (payload);
create index events_tags on events using GIN (tags, payload) where hi is not null;
CREATE INDEX events_span ON events USING gist (int4range(lo, hi));
CREATE INDEX events_code_prefix ON events USING spgist (code COLLATE "C");
CREATE INDEX events_created ON events USING brin (created_at, id);
