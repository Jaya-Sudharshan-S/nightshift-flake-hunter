import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { sha256Hex } from "../agents/contracts.js";
import type { NightShiftLedger } from "../state/ledger.js";
import {
  atomicWriteJson,
  loadTaskCheckpoint,
  readJsonIfExists,
} from "./checkpoint-saver.js";
import type { NightShiftLogger } from "./logger.js";
import { runSubprocess } from "./subprocess.js";

export interface LockfileData {
  pid: number;
  pgid: number;
  childPgids: number[];
  shiftId: string;
  startedAtUtc: string;
  heartbeatAtUtc: string;
}

export class AlreadyRunningError extends Error {
  readonly pid: number;
  readonly lockPath: string;

  constructor(pid: number, lockPath: string) {
    super(`NightShift already running with PID ${pid} (lock: ${lockPath})`);
    this.name = "AlreadyRunningError";
    this.pid = pid;
    this.lockPath = lockPath;
  }
}

export interface ReconcileAfterCrashOptions {
  ledger: NightShiftLedger;
  logger: NightShiftLogger;
  repoRoot: string;
  targetRepoPath: string;
  checkpointsDir: string;
  reapedPgids?: number[];
}

export interface ReconcileResult {
  resumedFromCrash: boolean;
  reapedPgids: number[];
  resetWorktrees: string[];
  pendingTasks: number;
}

let activeLockPath: string | null = null;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") {
      return true;
    }
    return false;
  }
}

function reapProcessGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") {
      try {
        process.kill(pgid, "SIGKILL");
      } catch {
        // Ignore ESRCH / already exited.
      }
    }
  }
}

function writeLockExclusive(lockPath: string, data: LockfileData): void {
  mkdirSync(dirname(lockPath), { recursive: true });
  const fd = openSync(
    lockPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
  try {
    writeSync(fd, JSON.stringify(data, null, 2), 0, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function acquireLockfile(
  lockPath: string,
  shiftId: string,
  logger?: NightShiftLogger,
): number[] {
  const reapedPgids: number[] = [];
  const now = new Date().toISOString();
  const payload: LockfileData = {
    pid: process.pid,
    pgid: process.pid,
    childPgids: [],
    shiftId,
    startedAtUtc: now,
    heartbeatAtUtc: now,
  };

  try {
    writeLockExclusive(lockPath, payload);
    activeLockPath = lockPath;
    return reapedPgids;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw err;
    }
  }

  const existing = readJsonIfExists<LockfileData>(lockPath);
  if (existing !== null && isPidAlive(existing.pid)) {
    throw new AlreadyRunningError(existing.pid, lockPath);
  }

  if (existing !== null) {
    for (const childPgid of existing.childPgids) {
      reapProcessGroup(childPgid);
      reapedPgids.push(childPgid);
      logger?.log({
        shiftId,
        role: "SYSTEM",
        taskId: "boot-reconcile",
        step: "REAP_ORPHAN_PGID",
        checkpointHash: "--------",
        durationMs: 0,
        exitCode: -9,
        verdict: "REAPED",
        meta: { pgid: childPgid, stalePid: existing.pid },
      });
    }
  }

  rmSync(lockPath, { force: true });
  writeLockExclusive(lockPath, payload);
  activeLockPath = lockPath;
  return reapedPgids;
}

export function registerChildPgid(pid: number, lockPath?: string): void {
  const target = lockPath ?? activeLockPath;
  if (!target || !existsSync(target)) {
    return;
  }
  const current = readJsonIfExists<LockfileData>(target);
  if (current === null) {
    return;
  }
  if (!current.childPgids.includes(pid)) {
    current.childPgids.push(pid);
  }
  current.heartbeatAtUtc = new Date().toISOString();
  atomicWriteJson(target, current);
}

export function unregisterChildPgid(pid: number, lockPath?: string): void {
  const target = lockPath ?? activeLockPath;
  if (!target || !existsSync(target)) {
    return;
  }
  const current = readJsonIfExists<LockfileData>(target);
  if (current === null) {
    return;
  }
  current.childPgids = current.childPgids.filter((id) => id !== pid);
  current.heartbeatAtUtc = new Date().toISOString();
  atomicWriteJson(target, current);
}

export function releaseLockfile(lockPath?: string): void {
  const target = lockPath ?? activeLockPath;
  if (!target) {
    return;
  }
  if (existsSync(target)) {
    rmSync(target, { force: true });
  }
  if (target === activeLockPath) {
    activeLockPath = null;
  }
}

function removeOrphanedTmpFiles(dir: string): number {
  if (!existsSync(dir)) {
    return 0;
  }
  let removed = 0;
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".tmp")) {
      rmSync(join(dir, entry), { force: true });
      removed += 1;
    }
  }
  return removed;
}

async function resetWorktreeClean(worktreePath: string): Promise<void> {
  await runSubprocess({
    cmd: "git",
    args: ["reset", "--hard", "origin/main"],
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
  await runSubprocess({
    cmd: "git",
    args: ["clean", "-fdx"],
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
}

export async function reconcileAfterCrash(
  options: ReconcileAfterCrashOptions,
): Promise<ReconcileResult> {
  const { ledger, logger, repoRoot, checkpointsDir } = options;
  const reapedPgids = [...(options.reapedPgids ?? [])];
  const resetWorktrees: string[] = [];

  removeOrphanedTmpFiles(checkpointsDir);
  removeOrphanedTmpFiles(join(repoRoot, "state", "checkpoints"));
  removeOrphanedTmpFiles(join(repoRoot, "state", "artifacts"));

  const failedSteps = ledger.markInFlightStepsFailed();
  const latestShift = ledger.getLatestShiftRun();
  const resumedFromCrash =
    reapedPgids.length > 0 ||
    failedSteps > 0 ||
    (latestShift !== undefined && latestShift.status === "RUNNING");

  if (latestShift === undefined) {
    return {
      resumedFromCrash,
      reapedPgids,
      resetWorktrees,
      pendingTasks: 0,
    };
  }

  const tasks = ledger.listTasksByShift(latestShift.shift_id);
  let pendingTasks = 0;

  for (const task of tasks) {
    if (
      task.phase === "DISCOVERED" ||
      task.phase === "TRIAGED" ||
      task.phase === "PATCHING" ||
      task.phase === "VERIFYING" ||
      task.phase === "REPORTING"
    ) {
      pendingTasks += 1;
    }

    if (task.phase === "PATCHING" && task.worktree_path) {
      const saved = loadTaskCheckpoint(checkpointsDir, task.task_id);
      const hasPatcherCheckpoint =
        saved !== null &&
        saved.completedSteps.some((step) =>
          step.nodeId.toLowerCase().includes("patch"),
        );

      if (!hasPatcherCheckpoint) {
        if (existsSync(task.worktree_path)) {
          await resetWorktreeClean(task.worktree_path);
          resetWorktrees.push(task.worktree_path);
        }
      } else if (existsSync(task.worktree_path)) {
        const expectedDiffHash =
          typeof saved.checkpoint.state.diffHash === "string"
            ? saved.checkpoint.state.diffHash
            : null;
        if (expectedDiffHash !== null) {
          const diffRes = await runSubprocess({
            cmd: "git",
            args: ["diff"],
            cwd: task.worktree_path,
            timeoutMs: 15_000,
          });
          const actualHash = sha256Hex(diffRes.stdout);
          if (actualHash !== expectedDiffHash) {
            await resetWorktreeClean(task.worktree_path);
            resetWorktrees.push(task.worktree_path);
          }
        }
      }
    }

    if (task.phase === "VERIFYING" && task.ce_task_id) {
      logger.log({
        shiftId: latestShift.shift_id,
        role: "SYSTEM",
        taskId: task.task_id,
        step: "PRESERVE_CE_TASK",
        checkpointHash: "--------",
        durationMs: 0,
        exitCode: 0,
        verdict: "PRESERVED",
        meta: { ceTaskId: task.ce_task_id },
      });
    }
  }

  return {
    resumedFromCrash,
    reapedPgids,
    resetWorktrees,
    pendingTasks,
  };
}

export function readLockfile(lockPath: string): LockfileData | null {
  return readJsonIfExists<LockfileData>(lockPath);
}

export function lockfilePathInRoot(repoRoot: string): string {
  return join(repoRoot, "state", "nightshift.lock");
}

export function readPidFromLock(lockPath: string): number | null {
  if (!existsSync(lockPath)) {
    return null;
  }
  const raw = readFileSync(lockPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<LockfileData>;
  return typeof parsed.pid === "number" ? parsed.pid : null;
}
