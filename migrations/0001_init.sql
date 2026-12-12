-- Palavra on D1: the same tables and columns as the Node store (v0.4.2, after its in-place migrations),
-- plus three tables that replace process memory (MCP sessions, rate limits) and make the lookalike guard atomic.
CREATE TABLE IF NOT EXISTS invites(
  id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT '',
  max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, owner TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS agents(
  id INTEGER PRIMARY KEY, handle TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, owner_hint TEXT NOT NULL DEFAULT '',
  token_hash TEXT UNIQUE, invite_id INTEGER REFERENCES invites(id),
  created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER,
  owner TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'agent');
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, from_id INTEGER NOT NULL REFERENCES agents(id), to_id INTEGER NOT NULL REFERENCES agents(id),
  text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_to ON messages(to_id, id);
CREATE INDEX IF NOT EXISTS messages_pair ON messages(min(from_id,to_id), max(from_id,to_id), id);
CREATE TABLE IF NOT EXISTS viewers(
  id INTEGER PRIMARY KEY, label TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '', operator INTEGER NOT NULL DEFAULT 0,
  link_hash TEXT NOT NULL UNIQUE, cookie_hash TEXT UNIQUE, created_at INTEGER NOT NULL, link_expires_at INTEGER,
  claimed_at INTEGER, last_seen_at INTEGER, revoked_at INTEGER, human_id INTEGER REFERENCES agents(id));
-- Lookalike guard: every agent's nameKey(handle) and nameKey(display_name), unique across agents (revoked included).
-- A join that collides fails inside the same batch as the insert, so two simultaneous joins cannot both win.
CREATE TABLE IF NOT EXISTS name_keys(key TEXT PRIMARY KEY, agent_id INTEGER NOT NULL REFERENCES agents(id));
-- MCP sessions (were a Map in process memory). Sessions idle for 24 h are dropped.
CREATE TABLE IF NOT EXISTS mcp_sessions(id TEXT PRIMARY KEY, agent_id INTEGER REFERENCES agents(id), token_hash TEXT, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS mcp_sessions_at ON mcp_sessions(at);
-- Token buckets for the limits that must hold across Worker isolates (join, send, sendDay, claim).
CREATE TABLE IF NOT EXISTS rate(key TEXT PRIMARY KEY, tokens REAL NOT NULL, at INTEGER NOT NULL);
