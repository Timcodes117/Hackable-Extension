-- Users, plans and minute usage. Live counts are kept in the session
-- Durable Object and written here about every 60 s and at session end.
CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  email TEXT,
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro')),
  pro_until INTEGER,                         -- unix seconds; NULL = not Pro
  trial_seconds_used INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS monthly_usage (
  uid TEXT NOT NULL REFERENCES users(uid),
  month TEXT NOT NULL,                       -- 'YYYY-MM' in UTC
  seconds_used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (uid, month)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL REFERENCES users(uid),
  plan TEXT NOT NULL CHECK (plan IN ('trial', 'pro', 'byok')),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  seconds INTEGER NOT NULL DEFAULT 0,
  end_reason TEXT
);
CREATE INDEX IF NOT EXISTS sessions_uid ON sessions(uid, started_at);
