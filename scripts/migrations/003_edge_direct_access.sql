ALTER TABLE branches
  ADD COLUMN IF NOT EXISTS public_id uuid;
UPDATE branches SET public_id = gen_random_uuid() WHERE public_id IS NULL;
ALTER TABLE branches
  ALTER COLUMN public_id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN public_id SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS branches_public_id_unique_idx
  ON branches(public_id);

ALTER TABLE sync_devices
  ADD COLUMN IF NOT EXISTS device_type text NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN IF NOT EXISTS edge_node_id text NOT NULL DEFAULT '';

ALTER TABLE sales
  ADD COLUMN IF NOT EXISTS device_id uuid,
  ADD COLUMN IF NOT EXISTS device_name text NOT NULL DEFAULT 'Perangkat tidak diketahui',
  ADD COLUMN IF NOT EXISTS edge_node_id text;
