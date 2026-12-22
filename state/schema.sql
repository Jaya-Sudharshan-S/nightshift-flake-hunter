PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS shift_runs (
  shift_id TEXT PRIMARY KEY,
  started_at_utc TEXT NOT NULL,
  last_heartbeat_utc TEXT NOT NULL,
  ended_at_utc TEXT,
  target_repo_sha TEXT NOT NULL,
  status TEXT NOT NULL,
  human_interactions INTEGER NOT NULL DEFAULT 0,
  total_test_executions INTEGER NOT NULL DEFAULT 0,
  crash_resumes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS flake_tasks (
  task_id TEXT PRIMARY KEY,
  shift_id TEXT NOT NULL REFERENCES shift_runs(shift_id),
  node_id TEXT NOT NULL,
  module_file TEXT NOT NULL,
  flake_class TEXT NOT NULL,
  baseline_fails INTEGER NOT NULL,
  baseline_runs INTEGER NOT NULL,
  priority_score REAL NOT NULL,
  phase TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  worktree_path TEXT,
  branch_name TEXT,
  tirion_session_id TEXT,
  ce_task_id TEXT,
  checkpoint_path TEXT,
  pr_url TEXT,
  quarantine_reason TEXT,
  updated_at_utc TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_flake_tasks_shift_phase_priority
  ON flake_tasks (shift_id, phase, priority_score DESC);

CREATE TABLE IF NOT EXISTS step_executions (
  idempotency_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES flake_tasks(task_id),
  step_name TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  artifact_path TEXT,
  exit_code INTEGER,
  duration_ms INTEGER,
  started_at_utc TEXT NOT NULL,
  completed_at_utc TEXT
);

CREATE INDEX IF NOT EXISTS idx_step_executions_task
  ON step_executions (task_id);

CREATE TABLE IF NOT EXISTS provider_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  event_type TEXT NOT NULL,
  exit_code INTEGER,
  ts_utc TEXT NOT NULL,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_provider_events_provider_ts
  ON provider_events (provider, ts_utc DESC);
