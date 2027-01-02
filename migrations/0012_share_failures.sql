-- Shares that keep failing, so that one isn't taken again and again: what's written before a failure is paid for. `key` is
-- the recorder and the system it shares; it's refused until `until`, and forgotten once it's applied.
CREATE TABLE share_failures (
  key TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  at INTEGER NOT NULL,
  until INTEGER NOT NULL DEFAULT 0
);
