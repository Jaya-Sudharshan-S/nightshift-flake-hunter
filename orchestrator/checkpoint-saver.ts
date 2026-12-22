import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStepResult,
  AgentWorkflowStreamEvent,
  AgentWorkflowStreamEventHandler,
} from "@future-agi/omega-core/workflow";
import { sha256Hex } from "../agents/contracts.js";
import type { NightShiftLedger } from "../state/ledger.js";
import type { NightShiftLogger } from "./logger.js";

export interface SavedTaskCheckpoint {
  runId: string;
  taskId: string;
  checkpoint: AgentWorkflowCheckpoint;
  completedSteps: AgentWorkflowStepResult[];
  previousCheckpoints: AgentWorkflowCheckpoint[];
  checkpointHash: string;
  savedAtUtc: string;
}

export interface CreateOmegaCheckpointSaverOptions {
  checkpointsDir: string;
  logger: NightShiftLogger;
  ledger: NightShiftLedger;
  shiftId?: string;
  taskId?: string;
}

export function atomicWriteJson(targetPath: string, payload: unknown): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const serialized = JSON.stringify(payload, null, 2);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;

  const fd = openSync(tmpPath, "w", 0o600);
  try {
    writeSync(fd, serialized, 0, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  renameSync(tmpPath, targetPath);
}

export function readJsonIfExists<T>(targetPath: string): T | null {
  if (!existsSync(targetPath)) {
    return null;
  }
  const raw = readFileSync(targetPath, "utf8");
  return JSON.parse(raw) as T;
}

function checkpointFilePath(checkpointsDir: string, taskId: string): string {
  const safeTaskId = taskId.replaceAll(/[^A-Za-z0-9_.-]/g, "_");
  return join(checkpointsDir, `${safeTaskId}.checkpoint.json`);
}

export function loadTaskCheckpoint(
  checkpointsDir: string,
  taskId: string,
): SavedTaskCheckpoint | null {
  return readJsonIfExists<SavedTaskCheckpoint>(
    checkpointFilePath(checkpointsDir, taskId),
  );
}

export function clearTaskCheckpoint(
  checkpointsDir: string,
  taskId: string,
): void {
  const target = checkpointFilePath(checkpointsDir, taskId);
  if (existsSync(target)) {
    rmSync(target, { force: true });
  }
}

export function createOmegaCheckpointSaver(
  options: CreateOmegaCheckpointSaverOptions,
): AgentWorkflowStreamEventHandler {
  const completedSteps: AgentWorkflowStepResult[] = [];
  const previousCheckpoints: AgentWorkflowCheckpoint[] = [];

  return (event: AgentWorkflowStreamEvent): void => {
    if (event.kind === "workflow.step.finished" && event.step !== undefined) {
      completedSteps.push(event.step);
      return;
    }

    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) {
      return;
    }

    const taskId = options.taskId ?? event.workflowRunId;
    const targetPath = checkpointFilePath(options.checkpointsDir, taskId);
    const savedAtUtc = new Date().toISOString();
    const checkpointHash = sha256Hex(
      JSON.stringify({
        runId: event.workflowRunId,
        taskId,
        checkpoint: event.checkpoint,
      }),
    ).slice(0, 8);

    const record: SavedTaskCheckpoint = {
      runId: event.workflowRunId,
      taskId,
      checkpoint: event.checkpoint,
      completedSteps: [...completedSteps],
      previousCheckpoints: [...previousCheckpoints],
      checkpointHash,
      savedAtUtc,
    };

    atomicWriteJson(targetPath, record);
    previousCheckpoints.push(event.checkpoint);

    try {
      const existingTasks = options.shiftId
        ? options.ledger.listTasksByShift(options.shiftId)
        : [];
      const matched = existingTasks.find((t) => t.task_id === taskId);
      if (matched !== undefined) {
        options.ledger.updateTaskPhase(taskId, matched.phase, {
          checkpointPath: targetPath,
        });
      }
    } catch {
      // Checkpoint file is already durably written; do not fail workflow event handler.
    }

    options.logger.log(
      {
        shiftId: options.shiftId ?? "unknown",
        role: "SYSTEM",
        taskId,
        step: "CHECKPOINT_SAVED",
        checkpointHash,
        durationMs: 0,
        exitCode: 0,
        verdict: "SAVED",
        meta: {
          runId: event.workflowRunId,
          superstep: event.checkpoint.superstep,
          phase: event.checkpoint.phase,
          checkpointPath: targetPath,
        },
      },
      { fsync: true },
    );
  };
}
