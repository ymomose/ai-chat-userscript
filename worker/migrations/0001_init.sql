-- AI Chat Overlay storage: users and the per-user conversation index.
-- Conversation bodies and attachments live in R2 (see src/index.js).

CREATE TABLE users (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  -- SHA-256 (hex) of the access token; the token itself is never stored.
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER
);

CREATE TABLE conversations (
  user_id    TEXT NOT NULL,
  id         TEXT NOT NULL,
  host       TEXT NOT NULL,
  title      TEXT,
  mode       TEXT,
  page_url   TEXT,
  page_title TEXT,
  msg_count  INTEGER NOT NULL DEFAULT 0,
  bytes      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX conversations_by_host ON conversations (user_id, host, updated_at DESC);
CREATE INDEX conversations_by_time ON conversations (user_id, updated_at DESC);
