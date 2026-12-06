CREATE TABLE desktop_auth_flows (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('google','github','email')),
  challenge TEXT NOT NULL,
  port INTEGER NOT NULL CHECK(port BETWEEN 1024 AND 65535),
  expires_at TEXT NOT NULL,
  proof_hash TEXT,
  email TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX desktop_auth_flows_expiry ON desktop_auth_flows(expires_at);
CREATE INDEX desktop_auth_flows_user ON desktop_auth_flows(user_id) WHERE user_id IS NOT NULL;
CREATE TABLE desktop_oauth_states (
  state_hash TEXT PRIMARY KEY,
  flow_id TEXT NOT NULL REFERENCES desktop_auth_flows(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('google','github')),
  verifier TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX desktop_oauth_states_flow ON desktop_oauth_states(flow_id);
