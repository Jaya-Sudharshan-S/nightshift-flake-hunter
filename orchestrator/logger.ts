import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type AgentRole,
  type ShiftLogEntry,
  ShiftLogEntrySchema,
} from "../agents/contracts.js";

export interface NightShiftLoggerOptions {
  runsDir?: string;
  logPath?: string;
  jsonlPath?: string;
  sensitiveEnvKeys?: readonly string[];
}

export interface HeartbeatLogInput {
  shiftId: string;
  uptimeMs: number;
  cumulativeTests: number;
  rssMb: number;
  freeDiskMb: number;
  activeTaskId?: string | null;
  sonarGateStatus?: string | null;
}

const DEFAULT_SENSITIVE_ENV_KEYS = [
  "SONAR_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
];

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bghp_[A-Za-z0-9_]{8,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
];

function sanitizeString(input: string, secretValues: readonly string[]): string {
  let out = input.replaceAll(/[\r\n]+/g, " ");
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  for (const secret of secretValues) {
    if (secret.length >= 6 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function sanitizeValue(value: unknown, secretValues: readonly string[]): unknown {
  if (typeof value === "string") {
    return sanitizeString(value, secretValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, secretValues));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeValue(v, secretValues);
    }
    return out;
  }
  return value;
}

export class NightShiftLogger {
  readonly logPath: string;
  readonly jsonlPath: string;
  private readonly logFd: number;
  private readonly jsonlFd: number;
  private readonly secretValues: string[];

  constructor(options: NightShiftLoggerOptions = {}) {
    const baseDir = options.runsDir ?? "runs";
    this.logPath = options.logPath ?? join(baseDir, "night-shift.log");
    this.jsonlPath = options.jsonlPath ?? join(baseDir, "night-shift.jsonl");

    mkdirSync(dirname(this.logPath), { recursive: true });
    mkdirSync(dirname(this.jsonlPath), { recursive: true });

    this.logFd = openSync(this.logPath, "a", 0o644);
    this.jsonlFd = openSync(this.jsonlPath, "a", 0o644);

    const envKeys = options.sensitiveEnvKeys ?? DEFAULT_SENSITIVE_ENV_KEYS;
    this.secretValues = envKeys
      .map((k) => process.env[k])
      .filter((v): v is string => typeof v === "string" && v.length > 0);
  }

  log(
    entry: Omit<ShiftLogEntry, "tsUtc"> & { tsUtc?: string },
    options: { fsync?: boolean } = {},
  ): ShiftLogEntry {
    const sanitizedMeta =
      entry.meta !== undefined
        ? (sanitizeValue(entry.meta, this.secretValues) as Record<string, unknown>)
        : undefined;

    const normalized: ShiftLogEntry = ShiftLogEntrySchema.parse({
      tsUtc: entry.tsUtc ?? new Date().toISOString(),
      shiftId: sanitizeString(entry.shiftId, this.secretValues),
      role: entry.role,
      taskId: sanitizeString(entry.taskId, this.secretValues),
      step: sanitizeString(entry.step, this.secretValues),
      checkpointHash: sanitizeString(entry.checkpointHash, this.secretValues),
      durationMs: Math.max(0, Math.round(entry.durationMs)),
      exitCode: entry.exitCode,
      verdict: sanitizeString(entry.verdict, this.secretValues),
      ...(sanitizedMeta !== undefined ? { meta: sanitizedMeta } : {}),
    });

    const line = [
      normalized.tsUtc,
      `shift=${normalized.shiftId}`,
      `role=${normalized.role}`,
      `task=${normalized.taskId}`,
      `step=${normalized.step}`,
      `ckpt=${normalized.checkpointHash}`,
      `dur=${normalized.durationMs}ms`,
      `exit=${normalized.exitCode}`,
      `verdict=${normalized.verdict}`,
    ].join(" | ");

    writeSync(this.logFd, `${line}\n`, null, "utf8");
    writeSync(this.jsonlFd, `${JSON.stringify(normalized)}\n`, null, "utf8");

    const critical =
      options.fsync === true ||
      normalized.step === "CHECKPOINT_SAVED" ||
      normalized.step.startsWith("PHASE_") ||
      normalized.step === "SHIFT_STARTED" ||
      normalized.step === "SHIFT_FINISHED";

    if (critical) {
      fsyncSync(this.logFd);
      fsyncSync(this.jsonlFd);
    }

    return normalized;
  }

  logHeartbeat(input: HeartbeatLogInput): ShiftLogEntry {
    return this.log(
      {
        shiftId: input.shiftId,
        role: "SYSTEM" satisfies AgentRole,
        taskId: input.activeTaskId ?? "none",
        step: "HEARTBEAT",
        checkpointHash: "--------",
        durationMs: input.uptimeMs,
        exitCode: 0,
        verdict: "ALIVE",
        meta: {
          uptimeMs: input.uptimeMs,
          cumulativeTests: input.cumulativeTests,
          rssMb: input.rssMb,
          freeDiskMb: input.freeDiskMb,
          activeTaskId: input.activeTaskId ?? null,
          sonarGateStatus: input.sonarGateStatus ?? null,
        },
      },
      { fsync: true },
    );
  }

  computeJsonlSha256(): string {
    if (!existsSync(this.jsonlPath)) {
      return createHash("sha256").update("", "utf8").digest("hex");
    }
    const content = readFileSync(this.jsonlPath);
    return createHash("sha256").update(content).digest("hex");
  }

  close(): void {
    fsyncSync(this.logFd);
    fsyncSync(this.jsonlFd);
    closeSync(this.logFd);
    closeSync(this.jsonlFd);
  }
}
