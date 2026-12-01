-- Per-user settings, one row per setting so two devices changing different
-- settings never overwrite each other: a write only lands when it is at
-- least as new as the stored value (last writer by updated_at wins).

CREATE TABLE settings (
  user_id    TEXT NOT NULL,
  key        TEXT NOT NULL,
  -- JSON text of the value; NULL means the setting was cleared.
  value      TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
);
