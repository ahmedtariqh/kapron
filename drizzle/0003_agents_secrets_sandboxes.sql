CREATE TABLE IF NOT EXISTS kapron_secrets (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'global',
  scope_id TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  masked TEXT NOT NULL,
  sealed TEXT NOT NULL,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_kapron_secrets_owner_name_scope
  ON kapron_secrets (owner, name, scope, scope_id);

CREATE TABLE IF NOT EXISTS kapron_secret_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  secret_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  purpose TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kapron_sandboxes (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  endpoint TEXT,
  secret_id TEXT,
  image TEXT,
  cpu_limit REAL NOT NULL DEFAULT 1,
  memory_mb INTEGER NOT NULL DEFAULT 512,
  ttl_seconds INTEGER NOT NULL DEFAULT 300,
  network_policy TEXT NOT NULL DEFAULT 'none',
  status TEXT NOT NULL DEFAULT 'idle',
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner, id)
);

CREATE TABLE IF NOT EXISTS kapron_agent_groups (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'custom',
  description TEXT NOT NULL DEFAULT '',
  coordinator_id TEXT,
  shared_memory_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner, id)
);

CREATE TABLE IF NOT EXISTS kapron_agents (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  group_id TEXT,
  role TEXT NOT NULL DEFAULT 'worker',
  status TEXT NOT NULL DEFAULT 'paused',
  interval_ms INTEGER NOT NULL DEFAULT 60000,
  sandbox_id TEXT,
  connection_id TEXT NOT NULL DEFAULT 'demo',
  model TEXT NOT NULL DEFAULT 'local-demo',
  prompt TEXT NOT NULL DEFAULT '',
  state_json TEXT NOT NULL DEFAULT '{}',
  secret_ids_json TEXT NOT NULL DEFAULT '[]',
  skill_ids_json TEXT NOT NULL DEFAULT '[]',
  connector_ids_json TEXT NOT NULL DEFAULT '[]',
  max_runs_per_hour INTEGER NOT NULL DEFAULT 60,
  run_count INTEGER NOT NULL DEFAULT 0,
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  next_run_at TEXT,
  last_error TEXT,
  last_output TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner, id)
);

CREATE INDEX IF NOT EXISTS idx_kapron_agents_due
  ON kapron_agents (status, next_run_at);

CREATE TABLE IF NOT EXISTS kapron_agent_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  group_id TEXT,
  status TEXT NOT NULL,
  sandbox_id TEXT,
  output TEXT,
  error TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
