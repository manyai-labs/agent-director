-- Phase 2: Incremental Per-Matter FTS5 Disclosure Index & Persistent Legal Background Jobs
-- Enforces strict per-matter ethical walls (every row & FTS5 query scoped by matter_id)
-- and offloads heavy multi-GB indexing, 300 DPI OCR, Bates stamping, and offline Whisper transcription.

CREATE TABLE IF NOT EXISTS matter_disclosure_index (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  mount_id TEXT NOT NULL REFERENCES matter_disclosure_mounts(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
  page_num INTEGER NOT NULL DEFAULT 1,
  mtime_ms INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  text_body TEXT NOT NULL DEFAULT '',
  hostile_risk TEXT NOT NULL DEFAULT 'clean',
  indexed_at INTEGER NOT NULL,
  UNIQUE(mount_id, rel_path, page_num)
);

CREATE INDEX IF NOT EXISTS idx_disclosure_idx_matter_mount
  ON matter_disclosure_index(matter_id, mount_id, rel_path);

CREATE VIRTUAL TABLE IF NOT EXISTS matter_disclosure_fts USING fts5(
  matter_id UNINDEXED,
  mount_id UNINDEXED,
  rel_path,
  page_num UNINDEXED,
  text_body,
  content='matter_disclosure_index',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS matter_disclosure_idx_ai AFTER INSERT ON matter_disclosure_index BEGIN
  INSERT INTO matter_disclosure_fts(rowid, matter_id, mount_id, rel_path, page_num, text_body)
  VALUES (new.id, new.matter_id, new.mount_id, new.rel_path, new.page_num, new.text_body);
END;

CREATE TRIGGER IF NOT EXISTS matter_disclosure_idx_ad AFTER DELETE ON matter_disclosure_index BEGIN
  INSERT INTO matter_disclosure_fts(matter_disclosure_fts, rowid, matter_id, mount_id, rel_path, page_num, text_body)
  VALUES ('delete', old.id, old.matter_id, old.mount_id, old.rel_path, old.page_num, old.text_body);
END;

CREATE TRIGGER IF NOT EXISTS matter_disclosure_idx_au AFTER UPDATE ON matter_disclosure_index BEGIN
  INSERT INTO matter_disclosure_fts(matter_disclosure_fts, rowid, matter_id, mount_id, rel_path, page_num, text_body)
  VALUES ('delete', old.id, old.matter_id, old.mount_id, old.rel_path, old.page_num, old.text_body);
  INSERT INTO matter_disclosure_fts(rowid, matter_id, mount_id, rel_path, page_num, text_body)
  VALUES (new.id, new.matter_id, new.mount_id, new.rel_path, new.page_num, new.text_body);
END;

CREATE TABLE IF NOT EXISTS legal_jobs (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  progress_pct INTEGER NOT NULL DEFAULT 0,
  progress_message TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_legal_jobs_matter ON legal_jobs(matter_id, created_at DESC);
