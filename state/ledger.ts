import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { FlakeClass, TaskPhase } from "../agents/contracts.js";

export interface ShiftRunRow {
  shift_id: string;
  started_at_utc: string;
  last_heartbeat_utc: string;
  ended_at_utc: string | null;
  target_repo_sha: string;
  status: string;
  human_interactions: number;
  total_test_executions: number;
  crash_resumes: number;
}

export interface FlakeTaskRow {
  task_id: string;
  shift_id: string;
  node_id: string;
  module_file: string;
  flake_class: FlakeClass;
  baseline_fails: number;
  baseline_runs: number;
  priority_score: number;
  phase: TaskPhase;
  attempt_count: number;
  worktree_path: string | null;
  branch_name: string | null;
  tirion_session_id: string | null;
  ce_task_id: string | null;
  checkpoint_path: string | null;
  pr_url: string | null;
  quarantine_reason: string | null;
  updated_at_utc: string;
}

export interface StepExecutionRow {
  idempotency_key: string;
  task_id: string;
  step_name: string;
  attempt: number;
  status: string;
  artifact_path: string | null;
  exit_code: number | null;
  duration_ms: number | null;
  started_at_utc: string;
  completed_at_utc: string | null;
}

export interface ProviderEventRow {
  id: number;
  provider: string;
  event_type: string;
  exit_code: number | null;
  ts_utc: string;
  detail: string | null;
}

export interface UpsertFlakeTaskInput {
  taskId: string;
  shiftId: string;
  nodeId: string;
  moduleFile: string;
  flakeClass: FlakeClass;
  baselineFails: number;
  baselineRuns: number;
  priorityScore: number;
  phase: TaskPhase;
  attemptCount?: number;
  checkpointPath?: string | null;
}

export interface UpdateTaskPhaseOptions {
  checkpointPath?: string | null;
  prUrl?: string | null;
  quarantineReason?: string | null;
  attemptCount?: number;
}

export interface ShiftSummaryStats {
  shiftId: string;
  totalTasks: number;
  doneTasks: number;
  quarantinedTasks: number;
  deterministicSkipTasks: number;
  activeTasks: number;
  totalTestExecutions: number;
  crashResumes: number;
  humanInteractions: number;
}

function nowUtcIso(): string {
  return new Date().toISOString();
}

export class NightShiftLedger {
  private readonly db: Database.Database;

  constructor(dbPath: string, schemaPath?: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    const resolvedSchemaPath =
      schemaPath ?? join(dirname(fileURLToPath(import.meta.url)), "schema.sql");
    const schemaSql = readFileSync(resolvedSchemaPath, "utf8");
    this.db.exec(schemaSql);
  }

  startShiftRun(
    shiftId: string,
    targetRepoSha: string,
    status: string = "RUNNING",
  ): void {
    const ts = nowUtcIso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO shift_runs (
            shift_id, started_at_utc, last_heartbeat_utc, ended_at_utc,
            target_repo_sha, status
          ) VALUES (?, ?, ?, NULL, ?, ?)
          ON CONFLICT(shift_id) DO UPDATE SET
            last_heartbeat_utc = excluded.last_heartbeat_utc,
            target_repo_sha = excluded.target_repo_sha,
            status = excluded.status`,
        )
        .run(shiftId, ts, ts, targetRepoSha, status);
    });
    tx();
  }

  recordHeartbeat(shiftId: string): void {
    const ts = nowUtcIso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE shift_runs SET last_heartbeat_utc = ? WHERE shift_id = ?`,
        )
        .run(ts, shiftId);
    });
    tx();
  }

  incrementTestExecutions(shiftId: string, delta: number): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE shift_runs
           SET total_test_executions = total_test_executions + ?,
               last_heartbeat_utc = ?
           WHERE shift_id = ?`,
        )
        .run(delta, nowUtcIso(), shiftId);
    });
    tx();
  }

  incrementCrashResumes(shiftId: string): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE shift_runs
           SET crash_resumes = crash_resumes + 1,
               last_heartbeat_utc = ?
           WHERE shift_id = ?`,
        )
        .run(nowUtcIso(), shiftId);
    });
    tx();
  }

  finishShiftRun(shiftId: string, status: string): void {
    const ts = nowUtcIso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE shift_runs
           SET ended_at_utc = ?, last_heartbeat_utc = ?, status = ?
           WHERE shift_id = ?`,
        )
        .run(ts, ts, status, shiftId);
    });
    tx();
  }

  getLatestShiftRun(): ShiftRunRow | undefined {
    const tx = this.db.transaction((): ShiftRunRow | undefined => {
      return this.db
        .prepare(
          `SELECT shift_id, started_at_utc, last_heartbeat_utc, ended_at_utc,
                  target_repo_sha, status, human_interactions,
                  total_test_executions, crash_resumes
           FROM shift_runs
           ORDER BY started_at_utc DESC
           LIMIT 1`,
        )
        .get() as ShiftRunRow | undefined;
    });
    return tx();
  }

  upsertFlakeTask(task: UpsertFlakeTaskInput): void {
    const ts = nowUtcIso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO flake_tasks (
            task_id, shift_id, node_id, module_file, flake_class,
            baseline_fails, baseline_runs, priority_score, phase,
            attempt_count, checkpoint_path, updated_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET
            flake_class = excluded.flake_class,
            baseline_fails = excluded.baseline_fails,
            baseline_runs = excluded.baseline_runs,
            priority_score = excluded.priority_score,
            phase = excluded.phase,
            attempt_count = excluded.attempt_count,
            checkpoint_path = COALESCE(excluded.checkpoint_path, flake_tasks.checkpoint_path),
            updated_at_utc = excluded.updated_at_utc`,
        )
        .run(
          task.taskId,
          task.shiftId,
          task.nodeId,
          task.moduleFile,
          task.flakeClass,
          task.baselineFails,
          task.baselineRuns,
          task.priorityScore,
          task.phase,
          task.attemptCount ?? 0,
          task.checkpointPath ?? null,
          ts,
        );
    });
    tx();
  }

  updateTaskPhase(
    taskId: string,
    phase: TaskPhase,
    options?: UpdateTaskPhaseOptions,
  ): void {
    const ts = nowUtcIso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE flake_tasks
           SET phase = ?,
               checkpoint_path = COALESCE(?, checkpoint_path),
               pr_url = COALESCE(?, pr_url),
               quarantine_reason = COALESCE(?, quarantine_reason),
               attempt_count = COALESCE(?, attempt_count),
               updated_at_utc = ?
           WHERE task_id = ?`,
        )
        .run(
          phase,
          options?.checkpointPath ?? null,
          options?.prUrl ?? null,
          options?.quarantineReason ?? null,
          options?.attemptCount ?? null,
          ts,
          taskId,
        );
    });
    tx();
  }

  updateTaskWorktreeAndSession(
    taskId: string,
    worktreePath: string,
    branchName: string,
    tirionSessionId: string,
  ): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE flake_tasks
           SET worktree_path = ?,
               branch_name = ?,
               tirion_session_id = ?,
               updated_at_utc = ?
           WHERE task_id = ?`,
        )
        .run(worktreePath, branchName, tirionSessionId, nowUtcIso(), taskId);
    });
    tx();
  }

  saveTaskCeTaskId(taskId: string, ceTaskId: string): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE flake_tasks
           SET ce_task_id = ?, updated_at_utc = ?
           WHERE task_id = ?`,
        )
        .run(ceTaskId, nowUtcIso(), taskId);
    });
    tx();
  }

  claimNextRunnableTask(shiftId: string): FlakeTaskRow | undefined {
    const tx = this.db.transaction((): FlakeTaskRow | undefined => {
      return this.db
        .prepare(
          `SELECT task_id, shift_id, node_id, module_file, flake_class,
                  baseline_fails, baseline_runs, priority_score, phase,
                  attempt_count, worktree_path, branch_name, tirion_session_id,
                  ce_task_id, checkpoint_path, pr_url, quarantine_reason,
                  updated_at_utc
           FROM flake_tasks
           WHERE shift_id = ?
             AND phase IN ('DISCOVERED', 'TRIAGED', 'PATCHING', 'VERIFYING', 'REPORTING')
           ORDER BY priority_score DESC, task_id ASC
           LIMIT 1`,
        )
        .get(shiftId) as FlakeTaskRow | undefined;
    });
    return tx();
  }

  listTasksByShift(shiftId: string): FlakeTaskRow[] {
    const tx = this.db.transaction((): FlakeTaskRow[] => {
      return this.db
        .prepare(
          `SELECT task_id, shift_id, node_id, module_file, flake_class,
                  baseline_fails, baseline_runs, priority_score, phase,
                  attempt_count, worktree_path, branch_name, tirion_session_id,
                  ce_task_id, checkpoint_path, pr_url, quarantine_reason,
                  updated_at_utc
           FROM flake_tasks
           WHERE shift_id = ?
           ORDER BY priority_score DESC, task_id ASC`,
        )
        .all(shiftId) as FlakeTaskRow[];
    });
    return tx();
  }

  beginStep(
    key: string,
    taskId: string,
    stepName: string,
    attempt: number,
  ): void {
    const ts = nowUtcIso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO step_executions (
            idempotency_key, task_id, step_name, attempt, status,
            artifact_path, exit_code, duration_ms, started_at_utc, completed_at_utc
          ) VALUES (?, ?, ?, ?, 'RUNNING', NULL, NULL, NULL, ?, NULL)
          ON CONFLICT(idempotency_key) DO UPDATE SET
            status = 'RUNNING',
            started_at_utc = excluded.started_at_utc,
            completed_at_utc = NULL`,
        )
        .run(key, taskId, stepName, attempt, ts);
    });
    tx();
  }

  completeStep(
    key: string,
    artifactPath: string,
    exitCode: number,
    durationMs: number,
  ): void {
    const ts = nowUtcIso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE step_executions
           SET status = 'COMPLETED',
               artifact_path = ?,
               exit_code = ?,
               duration_ms = ?,
               completed_at_utc = ?
           WHERE idempotency_key = ?`,
        )
        .run(artifactPath, exitCode, durationMs, ts, key);
    });
    tx();
  }

  failStep(key: string, exitCode: number, durationMs: number): void {
    const ts = nowUtcIso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE step_executions
           SET status = 'FAILED',
               exit_code = ?,
               duration_ms = ?,
               completed_at_utc = ?
           WHERE idempotency_key = ?`,
        )
        .run(exitCode, durationMs, ts, key);
    });
    tx();
  }

  markInFlightStepsFailed(): number {
    const ts = nowUtcIso();
    const tx = this.db.transaction((): number => {
      const result = this.db
        .prepare(
          `UPDATE step_executions
           SET status = 'FAILED',
               exit_code = -9,
               completed_at_utc = ?
           WHERE status IN ('STARTED', 'RUNNING')`,
        )
        .run(ts);
      return result.changes;
    });
    return tx();
  }

  getCompletedStep(key: string): StepExecutionRow | undefined {
    const tx = this.db.transaction((): StepExecutionRow | undefined => {
      return this.db
        .prepare(
          `SELECT idempotency_key, task_id, step_name, attempt, status,
                  artifact_path, exit_code, duration_ms, started_at_utc,
                  completed_at_utc
           FROM step_executions
           WHERE idempotency_key = ? AND status = 'COMPLETED'`,
        )
        .get(key) as StepExecutionRow | undefined;
    });
    return tx();
  }

  recordProviderEvent(
    provider: string,
    eventType: string,
    exitCode: number | null,
    detail?: string,
  ): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO provider_events (
            provider, event_type, exit_code, ts_utc, detail
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(provider, eventType, exitCode, nowUtcIso(), detail ?? null);
    });
    tx();
  }

  getRecentProviderFailures(
    provider: string,
    windowMs: number,
  ): ProviderEventRow[] {
    const cutoffIso = new Date(Date.now() - Math.max(0, windowMs)).toISOString();
    const tx = this.db.transaction((): ProviderEventRow[] => {
      return this.db
        .prepare(
          `SELECT id, provider, event_type, exit_code, ts_utc, detail
           FROM provider_events
           WHERE provider = ?
             AND ts_utc >= ?
             AND event_type IN ('FAILURE', 'RATE_LIMIT', 'TIMEOUT', 'ERROR')
           ORDER BY ts_utc DESC, id DESC`,
        )
        .all(provider, cutoffIso) as ProviderEventRow[];
    });
    return tx();
  }

  getShiftSummaryStats(shiftId: string): ShiftSummaryStats {
    const tx = this.db.transaction((): ShiftSummaryStats => {
      const counts = this.db
        .prepare(
          `SELECT
             COUNT(*) AS total_tasks,
             COALESCE(SUM(CASE WHEN phase = 'DONE' THEN 1 ELSE 0 END), 0) AS done_tasks,
             COALESCE(SUM(CASE WHEN phase = 'QUARANTINED' THEN 1 ELSE 0 END), 0) AS quarantined_tasks,
             COALESCE(SUM(CASE WHEN phase = 'DETERMINISTIC_SKIP' THEN 1 ELSE 0 END), 0) AS deterministic_skip_tasks,
             COALESCE(SUM(CASE WHEN phase IN ('DISCOVERED', 'TRIAGED', 'PATCHING', 'VERIFYING', 'REPORTING') THEN 1 ELSE 0 END), 0) AS active_tasks
           FROM flake_tasks
           WHERE shift_id = ?`,
        )
        .get(shiftId) as
        | {
            total_tasks: number;
            done_tasks: number;
            quarantined_tasks: number;
            deterministic_skip_tasks: number;
            active_tasks: number;
          }
        | undefined;

      const shift = this.db
        .prepare(
          `SELECT total_test_executions, crash_resumes, human_interactions
           FROM shift_runs
           WHERE shift_id = ?`,
        )
        .get(shiftId) as
        | {
            total_test_executions: number;
            crash_resumes: number;
            human_interactions: number;
          }
        | undefined;

      return {
        shiftId,
        totalTasks: counts?.total_tasks ?? 0,
        doneTasks: counts?.done_tasks ?? 0,
        quarantinedTasks: counts?.quarantined_tasks ?? 0,
        deterministicSkipTasks: counts?.deterministic_skip_tasks ?? 0,
        activeTasks: counts?.active_tasks ?? 0,
        totalTestExecutions: shift?.total_test_executions ?? 0,
        crashResumes: shift?.crash_resumes ?? 0,
        humanInteractions: shift?.human_interactions ?? 0,
      };
    });
    return tx();
  }

  close(): void {
    this.db.close();
  }
}
