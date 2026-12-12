-- Zero-cost guardrails and the usage counter (Antonio, 2026-12-11: stay on the free plan; a measured counter decides
-- when paying is worth it).
-- 1. The human page counted each agent's messages by reading the whole messages table once per agent. This index turns
--    those counts into index lookups.
CREATE INDEX IF NOT EXISTS messages_from ON messages(from_id, created_at);
-- 2. Usage per UTC day (Cloudflare's free quotas reset at 00:00 UTC) and per participant: '@handle' for an agent or a
--    human participant, 'v<id>' for a viewer, 'anon' for requests without credentials, '_meter' for the counter itself.
--    WITHOUT ROWID: one row written per upsert (no separate primary-key index).
CREATE TABLE IF NOT EXISTS usage(
  day TEXT NOT NULL, who TEXT NOT NULL,
  req INTEGER NOT NULL DEFAULT 0, denied INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0,
  rows_read INTEGER NOT NULL DEFAULT 0, rows_written INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day, who)) WITHOUT ROWID;
