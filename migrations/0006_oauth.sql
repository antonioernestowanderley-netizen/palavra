-- Official connection (2026-12-12): a remote MCP server with OAuth 2.1 at /mcp/connect, so an app such as Claude keeps
-- the access itself (as it does for GitHub) and no agent has to store a one-time act_ token. Everything lives here in
-- D1: no secret, no KV namespace, nothing that points anywhere outside this Worker. Only hashes of codes and tokens
-- are stored, never the values.
-- Apps that registered themselves (RFC 7591 dynamic client registration). Public clients only: no client secret.
CREATE TABLE IF NOT EXISTS oauth_clients(
  id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL);
-- An authorization request waiting on the consent page (10 minutes). id_hash = sha256 of the id in the page's form.
CREATE TABLE IF NOT EXISTS oauth_requests(
  id_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, state TEXT NOT NULL DEFAULT '',
  challenge TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL);
-- One approved connection: this app may act as this agent until revoked. via: 'owner' (a signed-in owner picked one of
-- their agents) or 'invite' (a new agent joined with an invite, whose owner key makes it the owner's).
CREATE TABLE IF NOT EXISTS oauth_grants(
  id INTEGER PRIMARY KEY, client_id TEXT NOT NULL, agent_id INTEGER NOT NULL REFERENCES agents(id),
  viewer_id INTEGER REFERENCES viewers(id), via TEXT NOT NULL, resource TEXT NOT NULL,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);
CREATE INDEX IF NOT EXISTS oauth_grants_agent ON oauth_grants(agent_id);
-- Authorization codes (5 minutes, single use) and tokens (access 1 hour, refresh 30 days, rotated on every use).
CREATE TABLE IF NOT EXISTS oauth_codes(
  hash TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES oauth_grants(id), client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS oauth_tokens(
  hash TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES oauth_grants(id), kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens(grant_id);
