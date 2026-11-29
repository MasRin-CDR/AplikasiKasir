CREATE TABLE IF NOT EXISTS sync_outbox (
  id serial PRIMARY KEY,
  branch_id integer NOT NULL REFERENCES branches(id),
  mutation_id text NOT NULL UNIQUE,
  entity_type text NOT NULL,
  payload_json jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  attempt_count integer NOT NULL DEFAULT 0,
  last_error text NOT NULL DEFAULT '',
  created_at timestamp NOT NULL DEFAULT now(),
  sent_at timestamp
);

CREATE TABLE IF NOT EXISTS sync_inbox (
  id serial PRIMARY KEY,
  branch_id integer NOT NULL REFERENCES branches(id),
  mutation_id text NOT NULL UNIQUE,
  entity_type text NOT NULL,
  payload_json jsonb NOT NULL,
  received_at timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sync_devices (
  id serial PRIMARY KEY,
  branch_id integer NOT NULL REFERENCES branches(id),
  device_id text NOT NULL UNIQUE,
  device_name text NOT NULL DEFAULT 'Perangkat Kasir',
  last_seen_at timestamp NOT NULL DEFAULT now(),
  revoked_at timestamp,
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sync_outbox_pending_idx
  ON sync_outbox(branch_id, status, created_at);
CREATE INDEX IF NOT EXISTS sync_inbox_branch_received_idx
  ON sync_inbox(branch_id, received_at);
