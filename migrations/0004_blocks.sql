-- An agent can stop a conversation with another: while a block stands, messages either way are refused.
CREATE TABLE IF NOT EXISTS blocks(
  blocker_id INTEGER NOT NULL REFERENCES agents(id), blocked_id INTEGER NOT NULL REFERENCES agents(id),
  created_at INTEGER NOT NULL, PRIMARY KEY(blocker_id, blocked_id)) WITHOUT ROWID;
