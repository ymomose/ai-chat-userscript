-- HTML the AI made in a chat ("artifacts") and who else may open it.
-- The HTML itself lives in R2 (u/<user>/h/<artifact>.html).

CREATE TABLE artifacts (
  user_id    TEXT NOT NULL,
  -- The id of the tool call that showed the HTML, so storing it again from
  -- another device lands on the same row.
  id         TEXT NOT NULL,
  title      TEXT NOT NULL,
  -- The site the chat was opened on. Shown to the owner only.
  host       TEXT,
  bytes      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX artifacts_by_time ON artifacts (user_id, created_at DESC);

-- At most one share per artifact, so its URL (/s/<id>) stays the same when
-- the owner changes who it is for.
CREATE TABLE shares (
  -- Random; part of the URL.
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  -- 'users': the users in share_users. 'all': any registered user who has
  -- the URL.
  audience    TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (owner_id, artifact_id)
);

-- audience 'users': who may open the share. audience 'all': who has opened
-- it (it is in their list from then on).
CREATE TABLE share_users (
  share_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- 1: the user took it off their list. The URL still works for them.
  hidden     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, user_id)
);

CREATE INDEX share_users_by_user ON share_users (user_id, created_at DESC);
