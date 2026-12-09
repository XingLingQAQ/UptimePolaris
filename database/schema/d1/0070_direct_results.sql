CREATE TABLE monitor_probe_samples_versioned (
  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  scheduled_at BIGINT NOT NULL,
  source_version TEXT NOT NULL,
  observed_at BIGINT NOT NULL,
  status INTEGER NOT NULL CHECK (status IN (0,1,2)),
  latency_ms DOUBLE PRECISION NOT NULL,
  status_code INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  steps_json TEXT NOT NULL DEFAULT 'null',
  days_left DOUBLE PRECISION,
  records_json TEXT NOT NULL DEFAULT 'null',
  addons_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (monitor_id,node_id,scheduled_at,source_version)
);
INSERT INTO monitor_probe_samples_versioned(monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms)
SELECT monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms FROM monitor_probe_samples;
DROP TABLE monitor_probe_samples;
ALTER TABLE monitor_probe_samples_versioned RENAME TO monitor_probe_samples;
CREATE INDEX idx_monitor_probe_samples_monitor_sched ON monitor_probe_samples(monitor_id,scheduled_at);

ALTER TABLE agent_latency_samples ADD COLUMN target_version TEXT;
ALTER TABLE pending_notifications ADD COLUMN lease_token TEXT;
ALTER TABLE machine_history ADD COLUMN analytics_mask INTEGER NOT NULL DEFAULT 0;
