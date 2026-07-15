CREATE TABLE tenant_memberships (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'reviewer', 'read_only')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (email = lower(email) AND email LIKE '%_@_%._%')
);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  status INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX audit_events_created_at_idx ON audit_events(created_at);
CREATE INDEX audit_events_actor_idx ON audit_events(actor, created_at);

CREATE TRIGGER tenant_memberships_keep_owner_on_delete
BEFORE DELETE ON tenant_memberships
WHEN OLD.role = 'owner' AND (SELECT COUNT(*) FROM tenant_memberships WHERE role = 'owner') = 1
BEGIN
  SELECT RAISE(ABORT, 'A tenant must retain at least one owner');
END;

CREATE TRIGGER tenant_memberships_keep_owner_on_update
BEFORE UPDATE OF role ON tenant_memberships
WHEN OLD.role = 'owner' AND NEW.role != 'owner'
  AND (SELECT COUNT(*) FROM tenant_memberships WHERE role = 'owner') = 1
BEGIN
  SELECT RAISE(ABORT, 'A tenant must retain at least one owner');
END;
