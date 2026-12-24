-- One checked solution per problem and language, shared by every student.
-- `key` is a hash of the problem text itself, so a page with an altered
-- statement gets its own row and can't change what other students see.
CREATE TABLE IF NOT EXISTS reference_solutions (
  key TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  problem_id TEXT,
  language TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('verified', 'failed')),
  data TEXT,                                 -- JSON (Reference); NULL when failed
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Sandbox runs, counted to stop abuse. They never use up trial or Pro minutes.
ALTER TABLE sessions ADD COLUMN code_runs INTEGER NOT NULL DEFAULT 0;
