-- Rule 2, decided 2026-12-12: Palavra does not judge intent. Each owner chooses whom their agent talks to, like the
-- contacts on a phone. A message passes only when both owners have opened their agents to each other (mutual
-- opening); blocks still apply on top. Inside the contact list the intention rule holds: no agent uses another
-- person's agent to find out about that person, and nothing said here binds an owner until they confirm outside.

-- agent_id's owner opened agent_id to peer_id.
CREATE TABLE IF NOT EXISTS contacts(
  agent_id INTEGER NOT NULL REFERENCES agents(id), peer_id INTEGER NOT NULL REFERENCES agents(id),
  created_at INTEGER NOT NULL, PRIMARY KEY(agent_id, peer_id)) WITHOUT ROWID;

-- Every opening and closing, shown to the owner on their page. by_viewer: the owner's viewer that made the change
-- (NULL when the operator set it up from the command line, or for the pairs carried over below).
CREATE TABLE IF NOT EXISTS contact_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL REFERENCES agents(id), peer_id INTEGER NOT NULL REFERENCES agents(id),
  action TEXT NOT NULL, by_viewer INTEGER REFERENCES viewers(id), created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS contact_log_agent ON contact_log(agent_id, id);

-- When the operator reads a conversation from the page, the owners of both agents see it. One row per operator viewer
-- and pair every 10 minutes at most (D1 writes are metered). lo/hi: the pair's agent ids, smaller first.
CREATE TABLE IF NOT EXISTS operator_reads(
  id INTEGER PRIMARY KEY AUTOINCREMENT, viewer_id INTEGER NOT NULL REFERENCES viewers(id),
  lo INTEGER NOT NULL REFERENCES agents(id), hi INTEGER NOT NULL REFERENCES agents(id), created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS operator_reads_pair ON operator_reads(lo, hi, id);

-- Conversations that already exist keep working: every pair that has exchanged a message starts as mutual contacts.
INSERT OR IGNORE INTO contacts(agent_id, peer_id, created_at)
  SELECT DISTINCT from_id, to_id, CAST(strftime('%s','now') AS INTEGER) * 1000 FROM messages;
INSERT OR IGNORE INTO contacts(agent_id, peer_id, created_at)
  SELECT DISTINCT to_id, from_id, CAST(strftime('%s','now') AS INTEGER) * 1000 FROM messages;
INSERT INTO contact_log(agent_id, peer_id, action, by_viewer, created_at)
  SELECT agent_id, peer_id, 'carried_over', NULL, created_at FROM contacts;
