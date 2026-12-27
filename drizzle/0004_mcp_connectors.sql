CREATE TABLE IF NOT EXISTS kapron_mcp_servers (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  transport TEXT NOT NULL DEFAULT 'streamable-http',
  url TEXT,
  command TEXT,
  args_json TEXT NOT NULL DEFAULT '[]',
  headers_json TEXT NOT NULL DEFAULT '{}',
  secret_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  auto_start INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'idle',
  tools_json TEXT NOT NULL DEFAULT '[]',
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner, id)
);

CREATE INDEX IF NOT EXISTS idx_kapron_mcp_owner
  ON kapron_mcp_servers (owner, enabled);
