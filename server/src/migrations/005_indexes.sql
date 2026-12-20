-- Sprint 3 Performance: Secondary indexes for hot query paths.

CREATE INDEX IF NOT EXISTS idx_bots_user ON bots(user_id);
CREATE INDEX IF NOT EXISTS idx_approvals_bot_status ON approvals(bot_id, status);
CREATE INDEX IF NOT EXISTS idx_approvals_run ON approvals(run_id);
CREATE INDEX IF NOT EXISTS idx_tasks_bot_updated ON tasks(bot_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_routines_bot ON routines(bot_id);
CREATE INDEX IF NOT EXISTS idx_routines_trigger ON routines(trigger_id);
CREATE INDEX IF NOT EXISTS idx_skills_bot ON skills(bot_id);
CREATE INDEX IF NOT EXISTS idx_memories_bot_created ON memories(bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_exp ON auth_sessions(user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_rows_bot_created ON rows(bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_run_id);
