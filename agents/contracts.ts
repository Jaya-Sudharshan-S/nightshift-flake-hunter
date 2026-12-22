import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const FlakeClassSchema = z.enum([
  "TIMING_RACE",
  "UNSEEDED_RANDOM",
  "ORDER_POLLUTION",
  "CLOCK_TZ",
  "IO_PORT_LEAK",
  "DETERMINISTIC_FAILURE",
  "UNKNOWN_FLAKY",
]);
export type FlakeClass = z.infer<typeof FlakeClassSchema>;

export const TaskPhaseSchema = z.enum([
  "DISCOVERED",
  "TRIAGED",
  "PATCHING",
  "VERIFYING",
  "REPORTING",
  "DONE",
  "QUARANTINED",
  "DETERMINISTIC_SKIP",
]);
export type TaskPhase = z.infer<typeof TaskPhaseSchema>;

export const AgentRoleSchema = z.enum([
  "SYSTEM",
  "RUNNER",
  "TRIAGER",
  "PATCHER",
  "VERIFIER",
  "REPORTER",
  "PATROL",
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const RegimeStatsSchema = z.object({
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  failingSeeds: z.array(z.number().int()),
});
export type RegimeStats = z.infer<typeof RegimeStatsSchema>;

export const SweepModeSchema = z.enum([
  "discovery",
  "targeted",
  "stress50",
  "full_regression",
  "patrol",
]);
export type SweepMode = z.infer<typeof SweepModeSchema>;

export const SweepRequestSchema = z.object({
  shiftId: z.string().min(1),
  repoPath: z.string().min(1),
  repoSha: z.string().min(1),
  mode: SweepModeSchema,
  targetNodeId: z.string().min(1).optional(),
  moduleFile: z.string().min(1).optional(),
  seeds: z.array(z.number().int()),
  tzOverride: z.string().min(1).optional(),
  cpuJitter: z.boolean().optional(),
  workers: z.number().int().positive(),
});
export type SweepRequest = z.infer<typeof SweepRequestSchema>;

export const FlakeRegimesSchema = z.object({
  isolated: RegimeStatsSchema,
  stressed: RegimeStatsSchema,
  shuffledModule: RegimeStatsSchema,
  parallel: RegimeStatsSchema,
});
export type FlakeRegimes = z.infer<typeof FlakeRegimesSchema>;

export const FlakeEvidenceSchema = z.object({
  taskId: z.string().min(1),
  nodeId: z.string().min(1),
  moduleFile: z.string().min(1),
  baselineRuns: z.number().int().nonnegative(),
  baselineFails: z.number().int().nonnegative(),
  failureRate: z.number().min(0).max(1),
  wilsonLower95: z.number().min(0).max(1),
  classificationHint: FlakeClassSchema,
  regimes: FlakeRegimesSchema,
  polluterNodeId: z.string().min(1).optional(),
  failingSeed: z.number().int().optional(),
  tracebackArtifactPath: z.string().min(1),
  reproCommand: z.string().min(1),
});
export type FlakeEvidence = z.infer<typeof FlakeEvidenceSchema>;

export const SonarIssueSchema = z.object({
  key: z.string().min(1),
  rule: z.string().min(1),
  severity: z.string().min(1),
  type: z.string().min(1),
  component: z.string().min(1),
  line: z.number().int().positive().optional(),
  message: z.string(),
  status: z.string().min(1),
});
export type SonarIssue = z.infer<typeof SonarIssueSchema>;

export const CodeSliceSchema = z.object({
  file: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  content: z.string(),
});
export type CodeSlice = z.infer<typeof CodeSliceSchema>;

export const DiagnosisPacketSchema = z.object({
  taskId: z.string().min(1),
  nodeId: z.string().min(1),
  flakeClass: FlakeClassSchema,
  confidence: z.number().min(0).max(1),
  rootCauseHypothesis: z.string().min(1),
  suspectFiles: z.array(z.string().min(1)),
  codeSlices: z.array(CodeSliceSchema),
  gitBlameSummary: z.string(),
  sonarIssues: z.array(SonarIssueSchema),
  polluterNodeId: z.string().min(1).optional(),
  priorityScore: z.number(),
});
export type DiagnosisPacket = z.infer<typeof DiagnosisPacketSchema>;

export const PatchProposalSchema = z.object({
  taskId: z.string().min(1),
  attempt: z.number().int().positive(),
  worktreePath: z.string().min(1),
  branchName: z.string().min(1),
  baseSha: z.string().min(1),
  diffHash: z.string().min(1),
  tirionSessionId: z.string().min(1),
  tirionExitCode: z.number().int(),
  touchedFiles: z.array(z.string().min(1)),
  linesAdded: z.number().int().nonnegative(),
  linesRemoved: z.number().int().nonnegative(),
  unifiedDiff: z.string(),
  tirionSummary: z.string(),
  usageTokens: z.number().int().nonnegative().optional(),
});
export type PatchProposal = z.infer<typeof PatchProposalSchema>;

export const AntiHackCheckSchema = z.object({
  name: z.string().min(1),
  passed: z.boolean(),
  detail: z.string(),
});
export type AntiHackCheck = z.infer<typeof AntiHackCheckSchema>;

export const AntiHackReportSchema = z.object({
  passed: z.boolean(),
  checks: z.array(AntiHackCheckSchema),
  violations: z.array(z.string()),
});
export type AntiHackReport = z.infer<typeof AntiHackReportSchema>;

export const VerificationStatusSchema = z.enum([
  "VERIFIED",
  "RETRY_PATCH",
  "QUARANTINE",
]);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

export const VerificationVerdictSchema = z.object({
  taskId: z.string().min(1),
  attempt: z.number().int().positive(),
  status: VerificationStatusSchema,
  antiHack: AntiHackReportSchema,
  stress50: RegimeStatsSchema.optional(),
  fullSuitePassed: z.boolean(),
  fullSuiteSummary: z.string().optional(),
  sonarBranchName: z.string().min(1).optional(),
  sonarCeTaskId: z.string().min(1).optional(),
  sonarGateStatus: z.string().min(1).optional(),
  sonarNewIssues: z.number().int().nonnegative(),
  failureReason: z.string().optional(),
});
export type VerificationVerdict = z.infer<typeof VerificationVerdictSchema>;

export const PublishStatusSchema = z.enum([
  "PR_OPENED",
  "PR_UPDATED",
  "QUARANTINED",
  "SKIPPED",
]);
export type PublishStatus = z.infer<typeof PublishStatusSchema>;

export const PublishReceiptSchema = z.object({
  taskId: z.string().min(1),
  status: PublishStatusSchema,
  branchName: z.string().min(1).optional(),
  commitSha: z.string().min(1).optional(),
  prNumber: z.number().int().positive().optional(),
  prUrl: z.string().min(1).optional(),
  reportUpdatedAt: z.string().min(1),
});
export type PublishReceipt = z.infer<typeof PublishReceiptSchema>;

export const ShiftLogEntrySchema = z.object({
  tsUtc: z.string().min(1),
  shiftId: z.string().min(1),
  role: AgentRoleSchema,
  taskId: z.string().min(1),
  step: z.string().min(1),
  checkpointHash: z.string().min(1),
  durationMs: z.number().int().nonnegative(),
  exitCode: z.number().int(),
  verdict: z.string().min(1),
  meta: z.record(z.unknown()).optional(),
});
export type ShiftLogEntry = z.infer<typeof ShiftLogEntrySchema>;

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function makeTaskId(repoSha: string, nodeId: string): string {
  return sha256Hex(`${repoSha}:${nodeId}`).slice(0, 16);
}

export function makeIdempotencyKey(
  taskId: string,
  stepName: string,
  attempt: number,
): string {
  return sha256Hex(`${taskId}:${stepName}:${attempt}`);
}

export function writeContentAddressedArtifact(
  dir: string,
  payload: unknown,
): string {
  mkdirSync(dir, { recursive: true });
  const serialized = JSON.stringify(payload, null, 2);
  const digest = sha256Hex(serialized);
  const finalPath = join(dir, `${digest}.json`);
  const tmpPath = join(dir, `${digest}.${process.pid}.${Date.now()}.tmp`);

  const fd = openSync(tmpPath, "w", 0o644);
  try {
    writeSync(fd, serialized, 0, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  renameSync(tmpPath, finalPath);
  return finalPath;
}

export function readArtifact<T>(path: string, schema: z.ZodType<T>): T {
  const raw = readFileSync(path, "utf8");
  const parsed: unknown = JSON.parse(raw);
  return schema.parse(parsed);
}
