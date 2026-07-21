CREATE TABLE oauth_transactions_next (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('slack', 'github', 'linear')),
  expires_at INTEGER NOT NULL,
  claimed_at INTEGER,
  created_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES broker_tenants(id)
);

INSERT INTO oauth_transactions_next
  (id, tenant_id, actor, provider, expires_at, claimed_at, created_at)
SELECT id, tenant_id, actor, provider, expires_at, claimed_at, created_at
FROM oauth_transactions;

DROP TABLE oauth_transactions;
ALTER TABLE oauth_transactions_next RENAME TO oauth_transactions;
CREATE INDEX oauth_transactions_expiry_idx ON oauth_transactions(expires_at, claimed_at);

CREATE TABLE broker_linear_workspaces (
  workspace_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workspace_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES broker_tenants(id)
);

CREATE INDEX broker_linear_workspaces_tenant_idx ON broker_linear_workspaces(tenant_id);
