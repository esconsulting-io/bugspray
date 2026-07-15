CREATE TABLE broker_tenants (
  id TEXT PRIMARY KEY,
  public_origin TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE oauth_transactions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('slack', 'github')),
  expires_at INTEGER NOT NULL,
  claimed_at INTEGER,
  created_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES broker_tenants(id)
);

CREATE TABLE broker_github_installations (
  installation_id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES broker_tenants(id)
);

CREATE TABLE broker_slack_workspaces (
  team_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  team_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES broker_tenants(id)
);

CREATE TABLE broker_audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  status INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX oauth_transactions_expiry_idx ON oauth_transactions(expires_at, claimed_at);
CREATE INDEX broker_github_installations_tenant_idx ON broker_github_installations(tenant_id);
CREATE INDEX broker_slack_workspaces_tenant_idx ON broker_slack_workspaces(tenant_id);
CREATE INDEX broker_audit_events_created_at_idx ON broker_audit_events(created_at);
