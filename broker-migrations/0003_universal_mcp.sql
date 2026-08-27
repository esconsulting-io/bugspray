CREATE TABLE mcp_gateway_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL CHECK (json_valid(redirect_uris)),
  grant_types TEXT NOT NULL CHECK (json_valid(grant_types)),
  response_types TEXT NOT NULL CHECK (json_valid(response_types)),
  last_used_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX mcp_gateway_clients_activity_idx ON mcp_gateway_clients(last_used_at);

CREATE TABLE mcp_gateway_registration_attempts (
  id TEXT PRIMARY KEY,
  client_key TEXT NOT NULL,
  registered_at INTEGER NOT NULL
);

CREATE INDEX mcp_gateway_registration_attempts_client_idx
  ON mcp_gateway_registration_attempts(client_key, registered_at);
CREATE INDEX mcp_gateway_registration_attempts_time_idx
  ON mcp_gateway_registration_attempts(registered_at);

CREATE TABLE mcp_gateway_authorization_requests (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  tenant_id TEXT,
  redirect_uri TEXT NOT NULL,
  state TEXT,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (client_id) REFERENCES mcp_gateway_clients(client_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id) REFERENCES broker_tenants(id)
);

CREATE INDEX mcp_gateway_authorization_requests_expiry_idx
  ON mcp_gateway_authorization_requests(expires_at);
CREATE INDEX mcp_gateway_authorization_requests_client_idx
  ON mcp_gateway_authorization_requests(client_id);

CREATE TABLE mcp_gateway_authorization_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'admin', 'reviewer', 'read_only')),
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (client_id) REFERENCES mcp_gateway_clients(client_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id) REFERENCES broker_tenants(id)
);

CREATE INDEX mcp_gateway_authorization_codes_expiry_idx
  ON mcp_gateway_authorization_codes(expires_at);
CREATE INDEX mcp_gateway_authorization_codes_client_idx
  ON mcp_gateway_authorization_codes(client_id);

CREATE TABLE mcp_gateway_access_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'admin', 'reviewer', 'read_only')),
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (client_id) REFERENCES mcp_gateway_clients(client_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id) REFERENCES broker_tenants(id)
);

CREATE INDEX mcp_gateway_access_tokens_expiry_idx
  ON mcp_gateway_access_tokens(expires_at);
CREATE INDEX mcp_gateway_access_tokens_client_idx
  ON mcp_gateway_access_tokens(client_id);
CREATE INDEX mcp_gateway_access_tokens_tenant_idx
  ON mcp_gateway_access_tokens(tenant_id);

CREATE TABLE mcp_gateway_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  access_token_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'admin', 'reviewer', 'read_only')),
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (client_id) REFERENCES mcp_gateway_clients(client_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id) REFERENCES broker_tenants(id)
);

CREATE INDEX mcp_gateway_refresh_tokens_expiry_idx
  ON mcp_gateway_refresh_tokens(expires_at);
CREATE INDEX mcp_gateway_refresh_tokens_client_idx
  ON mcp_gateway_refresh_tokens(client_id);
