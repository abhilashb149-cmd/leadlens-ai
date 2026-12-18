-- One-window leads + full admin editing: a recycle bin so "remove" never loses history (additive only).
CREATE TABLE IF NOT EXISTS recycle_bin (
  id INTEGER PRIMARY KEY, table_name TEXT NOT NULL, row_id INTEGER NOT NULL, label TEXT, data TEXT NOT NULL,
  reason TEXT, deleted_by_id INTEGER, deleted_at TEXT NOT NULL, restored_at TEXT, restored_by_id INTEGER);
CREATE INDEX IF NOT EXISTS ix_recycle_bin_at ON recycle_bin(deleted_at);
