CREATE TABLE IF NOT EXISTS edge_nodes (
  id serial PRIMARY KEY,
  node_id text NOT NULL UNIQUE,
  branch_id integer NOT NULL REFERENCES branches(id),
  name text NOT NULL,
  secret_hash text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  last_seen_at timestamp,
  revoked_at timestamp,
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS edge_nodes_branch_active_idx
  ON edge_nodes(branch_id, is_active);
