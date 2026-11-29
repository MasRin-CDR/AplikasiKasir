ALTER TABLE sync_inbox
  ADD COLUMN IF NOT EXISTS business_id integer REFERENCES businesses(id) DEFAULT 1,
  ADD COLUMN IF NOT EXISTS origin_node_id text,
  ADD COLUMN IF NOT EXISTS sequence bigint,
  ADD COLUMN IF NOT EXISTS event_version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS processing_started_at timestamp,
  ADD COLUMN IF NOT EXISTS processed_at timestamp,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamp,
  ADD COLUMN IF NOT EXISTS last_error text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS dead_lettered_at timestamp;

ALTER TABLE sync_outbox
  ADD COLUMN IF NOT EXISTS business_id integer REFERENCES businesses(id) DEFAULT 1,
  ADD COLUMN IF NOT EXISTS origin_node_id text,
  ADD COLUMN IF NOT EXISTS sequence bigint,
  ADD COLUMN IF NOT EXISTS event_version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS acknowledged_at timestamp;

UPDATE sync_inbox i
SET business_id = b.business_id
FROM branches b
WHERE i.branch_id = b.id AND i.business_id IS DISTINCT FROM b.business_id;

CREATE UNIQUE INDEX IF NOT EXISTS sync_inbox_node_sequence_unique_idx
  ON sync_inbox(origin_node_id, sequence)
  WHERE origin_node_id IS NOT NULL AND sequence IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sync_outbox_node_sequence_unique_idx
  ON sync_outbox(origin_node_id, sequence)
  WHERE origin_node_id IS NOT NULL AND sequence IS NOT NULL;
CREATE INDEX IF NOT EXISTS sync_inbox_ready_idx
  ON sync_inbox(status, next_attempt_at, received_at);
CREATE INDEX IF NOT EXISTS sync_inbox_stuck_idx
  ON sync_inbox(status, processing_started_at);

CREATE TABLE IF NOT EXISTS edge_nodes (
  id serial PRIMARY KEY,
  node_id text NOT NULL UNIQUE,
  business_id integer NOT NULL REFERENCES businesses(id) DEFAULT 1,
  branch_id integer NOT NULL REFERENCES branches(id),
  name text NOT NULL,
  secret_hash text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  last_received_sequence bigint NOT NULL DEFAULT 0,
  last_applied_sequence bigint NOT NULL DEFAULT 0,
  last_seen_at timestamp,
  revoked_at timestamp,
  created_at timestamp NOT NULL DEFAULT now()
);
UPDATE edge_nodes n
SET business_id = b.business_id
FROM branches b
WHERE n.branch_id = b.id AND n.business_id IS DISTINCT FROM b.business_id;

CREATE TABLE IF NOT EXISTS cloud_master_outbox (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  business_id integer NOT NULL REFERENCES businesses(id),
  branch_id integer REFERENCES branches(id),
  stream text NOT NULL DEFAULT 'master',
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  event_version integer NOT NULL DEFAULT 1,
  payload_json jsonb NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cloud_master_outbox_scope_idx
  ON cloud_master_outbox(business_id, stream, sequence);

CREATE TABLE IF NOT EXISTS sync_cursors (
  id serial PRIMARY KEY,
  node_id text NOT NULL,
  business_id integer NOT NULL REFERENCES businesses(id),
  branch_id integer NOT NULL REFERENCES branches(id),
  stream text NOT NULL,
  last_pulled_sequence bigint NOT NULL DEFAULT 0,
  last_applied_sequence bigint NOT NULL DEFAULT 0,
  initial_sync_state text NOT NULL DEFAULT 'PENDING',
  snapshot_sequence bigint,
  last_successful_at timestamp,
  updated_at timestamp NOT NULL DEFAULT now(),
  UNIQUE(node_id, stream)
);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  branch_id integer REFERENCES branches(id),
  node_id text,
  event_id text NOT NULL,
  direction text NOT NULL,
  reason text NOT NULL,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'OPEN',
  created_at timestamp NOT NULL DEFAULT now(),
  resolved_at timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS sync_conflict_event_node_direction_idx
  ON sync_conflicts(event_id, node_id, direction);

CREATE TABLE IF NOT EXISTS sync_event_applications (
  event_id text PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  branch_id integer NOT NULL REFERENCES branches(id),
  applied_at timestamp NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS edge_applied_events (
  id serial PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE,
  stream text NOT NULL,
  sequence bigint NOT NULL,
  applied_at timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS purchases (
  id serial PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  business_id integer NOT NULL REFERENCES businesses(id),
  branch_id integer NOT NULL REFERENCES branches(id),
  payload_json jsonb NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cash_register_events (
  id serial PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  business_id integer NOT NULL REFERENCES businesses(id),
  branch_id integer NOT NULL REFERENCES branches(id),
  event_type text NOT NULL,
  payload_json jsonb NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);
ALTER TABLE categories ADD COLUMN IF NOT EXISTS parent_id integer;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;

ALTER TABLE products ADD COLUMN IF NOT EXISTS subcategory_id integer REFERENCES categories(id);
ALTER TABLE products ADD COLUMN IF NOT EXISTS hpp bigint NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS tax_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE products ADD COLUMN IF NOT EXISTS tax_rate double precision NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS discount_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE products ADD COLUMN IF NOT EXISTS discount_type text NOT NULL DEFAULT 'fixed';
ALTER TABLE products ADD COLUMN IF NOT EXISTS discount_value double precision NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS weight double precision NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS dimensions_json jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE products ADD COLUMN IF NOT EXISTS qr_code text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS attributes_json jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE products ADD COLUMN IF NOT EXISTS catalog_scope text NOT NULL DEFAULT 'BRANCH';

CREATE TABLE IF NOT EXISTS product_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id integer NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id integer REFERENCES product_variants(id) ON DELETE CASCADE,
  storage_key text NOT NULL,
  image_url text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  mime_type text NOT NULL DEFAULT 'image/jpeg',
  created_at timestamp NOT NULL DEFAULT now(),
  UNIQUE(product_id, variant_id, sort_order)
);
CREATE INDEX IF NOT EXISTS product_images_product_idx ON product_images(product_id, is_primary, sort_order);

CREATE TABLE IF NOT EXISTS branch_product_pricing (
  id serial PRIMARY KEY,
  branch_id integer NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  product_id integer NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id integer REFERENCES product_variants(id) ON DELETE CASCADE,
  cost_price bigint NOT NULL,
  sell_price bigint NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  updated_at timestamp NOT NULL DEFAULT now(),
  UNIQUE(branch_id, product_id, variant_id)
);
CREATE INDEX IF NOT EXISTS branch_product_pricing_lookup_idx
  ON branch_product_pricing(branch_id, product_id, variant_id);

CREATE TABLE IF NOT EXISTS product_attribute_definitions (
  id serial PRIMARY KEY,
  name text NOT NULL,
  code text NOT NULL UNIQUE,
  input_type text NOT NULL DEFAULT 'text',
  options_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION append_cloud_master_outbox() RETURNS trigger AS $$
DECLARE
  row_json jsonb;
  row_branch_id integer;
  row_business_id integer;
  entity_key text;
BEGIN
  row_json := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  row_branch_id := NULLIF(row_json->>'branch_id', '')::integer;
  IF row_branch_id IS NULL AND NULLIF(row_json->>'product_id', '') IS NOT NULL THEN
    SELECT p.branch_id INTO row_branch_id FROM products p
    WHERE p.id = (row_json->>'product_id')::integer;
  END IF;
  SELECT b.business_id INTO row_business_id
  FROM branches b WHERE b.id = row_branch_id;
  IF TG_TABLE_NAME = 'businesses' THEN
    row_business_id := NULLIF(row_json->>'id', '')::integer;
  END IF;
  IF row_business_id IS NULL THEN
    SELECT min(id) INTO row_business_id FROM businesses;
  END IF;
  entity_key := COALESCE(row_json->>'id', row_json->>'code', row_json->>'name', '');

  INSERT INTO cloud_master_outbox
    (business_id, branch_id, stream, entity_type, entity_id, event_version, payload_json)
  VALUES (
    row_business_id,
    row_branch_id,
    'master',
    TG_TABLE_NAME,
    entity_key,
    1,
    jsonb_build_object('operation', TG_OP, 'record', row_json)
  );
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'businesses', 'branches', 'business_settings', 'categories', 'units',
    'products', 'product_variants', 'product_barcodes', 'product_images',
    'branch_product_pricing', 'product_attribute_definitions',
    'roles', 'permissions', 'role_permissions'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'cloud_master_outbox_' || table_name, table_name);
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION append_cloud_master_outbox()',
      'cloud_master_outbox_' || table_name,
      table_name
    );
  END LOOP;
END;
$$;
