ALTER TABLE monitor_probe_samples DROP CONSTRAINT monitor_probe_samples_pkey;
ALTER TABLE monitor_probe_samples ADD PRIMARY KEY (monitor_id,node_id,scheduled_at,source_version);
ALTER TABLE monitor_probe_samples ADD COLUMN status_code INTEGER NOT NULL DEFAULT 0;
ALTER TABLE monitor_probe_samples ADD COLUMN message TEXT NOT NULL DEFAULT '';
ALTER TABLE monitor_probe_samples ADD COLUMN steps_json TEXT NOT NULL DEFAULT 'null';
ALTER TABLE monitor_probe_samples ADD COLUMN days_left DOUBLE PRECISION;
ALTER TABLE monitor_probe_samples ADD COLUMN records_json TEXT NOT NULL DEFAULT 'null';
ALTER TABLE monitor_probe_samples ADD COLUMN addons_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE agent_latency_samples ADD COLUMN target_version TEXT;
ALTER TABLE pending_notifications ADD COLUMN lease_token TEXT;
ALTER TABLE machine_history ADD COLUMN analytics_mask INTEGER NOT NULL DEFAULT 0;
