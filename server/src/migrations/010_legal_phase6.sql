-- Legal Workbench Phase 6: Automated Court-Deadline Alert Deduplication (`matter_deadline_alerts_sent`)

CREATE TABLE IF NOT EXISTS matter_deadline_alerts_sent (
  id TEXT PRIMARY KEY,
  deadline_id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  threshold_key TEXT NOT NULL CHECK (threshold_key IN ('14d', '7d', '48h', '24h', 'overdue')),
  channels_sent INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL,
  UNIQUE(deadline_id, threshold_key),
  FOREIGN KEY (deadline_id) REFERENCES matter_deadlines(id) ON DELETE CASCADE,
  FOREIGN KEY (matter_id) REFERENCES matters(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_deadline_alerts_matter_sent
  ON matter_deadline_alerts_sent(matter_id, sent_at DESC);
