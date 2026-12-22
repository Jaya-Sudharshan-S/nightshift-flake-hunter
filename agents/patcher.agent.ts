import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DiagnosisPacket,
  type FlakeEvidence,
  type PatchProposal,
  PatchProposalSchema,
  sha256Hex,
  writeContentAddressedArtifact,
} from "./contracts.js";
import { readJsonIfExists } from "../orchestrator/checkpoint-saver.js";
import type { CircuitBreakerRegistry } from "../orchestrator/circuit-breaker.js";
import type { NightShiftLogger } from "../orchestrator/logger.js";
import {
  buildNonInteractiveEnv,
  runSubprocess,
  type SubprocessResult,
} from "../orchestrator/subprocess.js";
import {
  registerChildPgid,
  unregisterChildPgid,
} from "../orchestrator/boot-reconciler.js";
import type { NightShiftLedger } from "../state/ledger.js";

export interface WorktreeInfo {
  worktreePath: string;
  branchName: string;
  baseRef: string;
  baseSha: string;
}

export interface RepairFeedback {
  antiHackViolations?: string[];
  stress50Summary?: string;
  sonarIssuesText?: string;
}

export interface PatcherContext {
  shiftId: string;
  hunterRepoRoot: string;
  targetRepoPath: string;
  artifactsDir: string;
  ledger: NightShiftLedger;
  logger?: NightShiftLogger;
  breaker?: CircuitBreakerRegistry;
  tirionCmd?: string;
  tirionProviderName?: string;
  retryBackoffBaseMs?: readonly number[];
  tirionRunner?: (opts: {
    cmd: string;
    args: string[];
    cwd: string;
    timeoutMs: number;
  }) => Promise<SubprocessResult>;
}

interface TirionResultJson {
  session_id?: string;
  outcome?: string;
  final_text?: string;
  usage?: {
    total_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
  };
}

function slugifyTestName(nodeId: string): string {
  const func = nodeId.split("::").pop() ?? nodeId;
  const slug = func
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  return (slug || "test").slice(0, 40);
}

async function resolveBaseRef(targetRepoPath: string): Promise<{
  baseRef: string;
  baseSha: string;
}> {
  const originCheck = await runSubprocess({
    cmd: "git",
    args: ["-C", targetRepoPath, "rev-parse", "--verify", "origin/main"],
    cwd: targetRepoPath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 10_000,
  });
  if (originCheck.exitCode === 0 && originCheck.stdout.trim()) {
    return { baseRef: "origin/main", baseSha: originCheck.stdout.trim() };
  }

  const mainCheck = await runSubprocess({
    cmd: "git",
    args: ["-C", targetRepoPath, "rev-parse", "--verify", "main"],
    cwd: targetRepoPath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 10_000,
  });
  if (mainCheck.exitCode === 0 && mainCheck.stdout.trim()) {
    return { baseRef: "main", baseSha: mainCheck.stdout.trim() };
  }

  const headCheck = await runSubprocess({
    cmd: "git",
    args: ["-C", targetRepoPath, "rev-parse", "HEAD"],
    cwd: targetRepoPath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 10_000,
  });
  return {
    baseRef: "HEAD",
    baseSha: headCheck.stdout.trim() || "HEAD",
  };
}

async function ensureGitExclude(worktreePath: string): Promise<void> {
  const gitDirRes = await runSubprocess({
    cmd: "git",
    args: ["-C", worktreePath, "rev-parse", "--git-dir"],
    cwd: worktreePath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 10_000,
  });
  const rawGitDir = gitDirRes.stdout.trim();
  if (!rawGitDir) {
    return;
  }
  const resolvedGitDir = rawGitDir.startsWith("/") || /^[A-Za-z]:/.test(rawGitDir)
    ? rawGitDir
    : join(worktreePath, rawGitDir);
  const excludePath = join(resolvedGitDir, "info", "exclude");
  mkdirSync(dirname(excludePath), { recursive: true });
  const existing = existsSync(excludePath)
    ? readFileSync(excludePath, "utf8")
    : "";
  const linesToAdd = [".nightshift-prompt.md", ".nightshift-result.json"].filter(
    (pattern) => !existing.includes(pattern),
  );
  if (linesToAdd.length > 0) {
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    appendFileSync(excludePath, `${prefix}${linesToAdd.join("\n")}\n`, "utf8");
  }
}

export async function ensureCleanWorktree(opts: {
  hunterRepoRoot: string;
  targetRepoPath: string;
  taskId: string;
  nodeId: string;
  attempt: number;
}): Promise<WorktreeInfo> {
  const shortTaskId = opts.taskId.slice(0, 8);
  const worktreePath = join(opts.hunterRepoRoot, ".worktrees", `fix-${shortTaskId}`);
  const branchName = `nightshift/fix-${slugifyTestName(opts.nodeId)}-${shortTaskId}`;
  const { baseRef, baseSha } = await resolveBaseRef(opts.targetRepoPath);

  mkdirSync(join(opts.hunterRepoRoot, ".worktrees"), { recursive: true });

  if (opts.attempt > 1 && existsSync(join(worktreePath, ".git"))) {
    await ensureGitExclude(worktreePath);
    return { worktreePath, branchName, baseRef, baseSha };
  }

  if (existsSync(worktreePath)) {
    await removeWorktree(opts.targetRepoPath, worktreePath, branchName, false);
  }

  const addRes = await runSubprocess({
    cmd: "git",
    args: [
      "-C",
      opts.targetRepoPath,
      "worktree",
      "add",
      "-B",
      branchName,
      worktreePath,
      baseRef,
    ],
    cwd: opts.targetRepoPath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 30_000,
  });

  if (addRes.exitCode !== 0) {
    throw new Error(
      `Failed to create worktree at ${worktreePath}: ${addRes.stderr || addRes.stdout}`,
    );
  }

  await ensureGitExclude(worktreePath);
  return { worktreePath, branchName, baseRef, baseSha };
}

export async function rollbackWorktree(
  worktreePath: string,
  baseRef?: string,
): Promise<void> {
  const targetRef = baseRef ?? (await resolveBaseRef(worktreePath)).baseRef;
  await runSubprocess({
    cmd: "git",
    args: ["reset", "--hard", targetRef],
    cwd: worktreePath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 30_000,
  });
  await runSubprocess({
    cmd: "git",
    args: ["clean", "-fdx"],
    cwd: worktreePath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 30_000,
  });
  await ensureGitExclude(worktreePath);
}

export async function removeWorktree(
  targetRepoPath: string,
  worktreePath: string,
  branchName?: string,
  deleteBranch: boolean = false,
): Promise<void> {
  await runSubprocess({
    cmd: "git",
    args: ["-C", targetRepoPath, "worktree", "remove", "--force", worktreePath],
    cwd: targetRepoPath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 30_000,
  });
  if (existsSync(worktreePath)) {
    rmSync(worktreePath, { recursive: true, force: true });
  }
  if (deleteBranch && branchName) {
    await runSubprocess({
      cmd: "git",
      args: ["-C", targetRepoPath, "branch", "-D", branchName],
      cwd: targetRepoPath,
      env: buildNonInteractiveEnv(),
      timeoutMs: 15_000,
    });
  }
}

function loadPromptTemplate(hunterRepoRoot: string, name: string): string {
  const fromRoot = join(hunterRepoRoot, "prompts", name);
  if (existsSync(fromRoot)) {
    return readFileSync(fromRoot, "utf8");
  }
  const besideAgent = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "prompts",
    name,
  );
  return readFileSync(besideAgent, "utf8");
}

function renderTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  let out = template;
  for (const [key, value] of Object.entries(vars)) {
    out = out.split(`{{${key}}}`).join(value);
  }
  return out;
}

function buildPromptContent(opts: {
  hunterRepoRoot: string;
  attempt: number;
  evidence: FlakeEvidence;
  diagnosis: DiagnosisPacket;
  traceback: string;
  repairFeedback?: RepairFeedback;
}): string {
  if (opts.attempt <= 1) {
    const template = loadPromptTemplate(
      opts.hunterRepoRoot,
      "patcher-initial.md.tmpl",
    );
    const trimmedTraceback = opts.traceback
      .split("\n")
      .slice(0, 40)
      .join("\n");
    const slicesText = opts.diagnosis.codeSlices
      .map(
        (s) =>
          `### ${s.file}:${s.startLine}-${s.endLine}\n\`\`\`python\n${s.content}\n\`\`\``,
      )
      .join("\n\n");
    const sonarText =
      opts.diagnosis.sonarIssues.length > 0
        ? opts.diagnosis.sonarIssues
            .map((i) => `- [${i.severity}] ${i.rule} (${i.component}:${i.line ?? 0}): ${i.message}`)
            .join("\n")
        : "None";

    return renderTemplate(template, {
      ATTEMPT: String(opts.attempt),
      NODE_ID: opts.diagnosis.nodeId,
      FLAKE_CLASS: opts.diagnosis.flakeClass,
      FAILURE_RATE: `${(opts.evidence.failureRate * 100).toFixed(1)}%`,
      BASELINE_FAILS: String(opts.evidence.baselineFails),
      BASELINE_RUNS: String(opts.evidence.baselineRuns),
      POLLUTER_NODE_ID: opts.diagnosis.polluterNodeId ?? "None detected",
      REPRO_COMMAND: opts.evidence.reproCommand,
      HYPOTHESIS: opts.diagnosis.rootCauseHypothesis,
      TRACEBACK: trimmedTraceback || "No traceback captured.",
      CODE_SLICES: slicesText || "No slices available.",
      GIT_BLAME_SUMMARY: opts.diagnosis.gitBlameSummary || "No git blame summary.",
      SONAR_ISSUES: sonarText,
    });
  }

  const template = loadPromptTemplate(
    opts.hunterRepoRoot,
    "patcher-repair.md.tmpl",
  );
  return renderTemplate(template, {
    ATTEMPT: String(opts.attempt),
    NODE_ID: opts.diagnosis.nodeId,
    FLAKE_CLASS: opts.diagnosis.flakeClass,
    ANTI_HACK_VIOLATIONS:
      opts.repairFeedback?.antiHackViolations?.join("; ") || "None",
    STRESS50_SUMMARY: opts.repairFeedback?.stress50Summary || "Not run",
    SONAR_REPAIR_ISSUES: opts.repairFeedback?.sonarIssuesText || "None",
    REPRO_COMMAND: opts.evidence.reproCommand,
  });
}

async function captureDiffMetrics(
  worktreePath: string,
  baseRef: string,
): Promise<{
  unifiedDiff: string;
  diffHash: string;
  touchedFiles: string[];
  linesAdded: number;
  linesRemoved: number;
}> {
  const [diffRes, namesRes, numstatRes] = await Promise.all([
    runSubprocess({
      cmd: "git",
      args: ["diff", baseRef],
      cwd: worktreePath,
      env: buildNonInteractiveEnv(),
      timeoutMs: 15_000,
    }),
    runSubprocess({
      cmd: "git",
      args: ["diff", "--name-only", baseRef],
      cwd: worktreePath,
      env: buildNonInteractiveEnv(),
      timeoutMs: 15_000,
    }),
    runSubprocess({
      cmd: "git",
      args: ["diff", "--numstat", baseRef],
      cwd: worktreePath,
      env: buildNonInteractiveEnv(),
      timeoutMs: 15_000,
    }),
  ]);

  const unifiedDiff = diffRes.stdout;
  const touchedFiles = namesRes.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(".nightshift-"));

  let linesAdded = 0;
  let linesRemoved = 0;
  for (const row of numstatRes.stdout.split("\n")) {
    const parts = row.trim().split(/\s+/);
    if (parts.length >= 2) {
      const add = Number.parseInt(parts[0] ?? "0", 10);
      const del = Number.parseInt(parts[1] ?? "0", 10);
      if (!Number.isNaN(add)) linesAdded += add;
      if (!Number.isNaN(del)) linesRemoved += del;
    }
  }

  return {
    unifiedDiff,
    diffHash: sha256Hex(unifiedDiff),
    touchedFiles,
    linesAdded,
    linesRemoved,
  };
}

export async function invokeTirionPatch(opts: {
  evidence: FlakeEvidence;
  diagnosis: DiagnosisPacket;
  attempt: number;
  ctx: PatcherContext;
  tirionSessionId?: string;
  repairFeedback?: RepairFeedback;
}): Promise<PatchProposal> {
  const { evidence, diagnosis, attempt, ctx } = opts;
  const startedAt = Date.now();

  const worktree = await ensureCleanWorktree({
    hunterRepoRoot: ctx.hunterRepoRoot,
    targetRepoPath: ctx.targetRepoPath,
    taskId: evidence.taskId,
    nodeId: evidence.nodeId,
    attempt,
  });

  const tracebackDoc = readJsonIfExists<{ traceback?: string }>(
    evidence.tracebackArtifactPath,
  );
  const promptText = buildPromptContent({
    hunterRepoRoot: ctx.hunterRepoRoot,
    attempt,
    evidence,
    diagnosis,
    traceback: tracebackDoc?.traceback ?? "",
    repairFeedback: opts.repairFeedback,
  });

  const promptFile = join(worktree.worktreePath, ".nightshift-prompt.md");
  const resultFile = join(worktree.worktreePath, ".nightshift-result.json");
  writeFileSync(promptFile, promptText, "utf8");
  if (existsSync(resultFile)) {
    rmSync(resultFile, { force: true });
  }

  const useResume = attempt > 1 && Boolean(opts.tirionSessionId);
  const timeoutSec = useResume ? 210 : 270;
  const args = [
    ...(useResume && opts.tirionSessionId
      ? ["--resume", opts.tirionSessionId]
      : []),
    "--prompt",
    "@.nightshift-prompt.md",
    "--format",
    "result-json",
    "--result-file",
    ".nightshift-result.json",
    "--timeout",
    String(timeoutSec),
    "--prompt-permission-mode",
    "fail-on-ask",
  ];

  const tirionCmd = ctx.tirionCmd ?? process.env.TIRION_BIN ?? "tirion";
  const providerName = ctx.tirionProviderName ?? "tirion";
  const backoffBase = ctx.retryBackoffBaseMs ?? [5_000, 15_000, 45_000];

  const executeOnce = async (): Promise<SubprocessResult> => {
    if (ctx.tirionRunner !== undefined) {
      return ctx.tirionRunner({
        cmd: tirionCmd,
        args,
        cwd: worktree.worktreePath,
        timeoutMs: (timeoutSec + 15) * 1000,
      });
    }
    return runSubprocess({
      cmd: tirionCmd,
      args,
      cwd: worktree.worktreePath,
      env: buildNonInteractiveEnv(),
      timeoutMs: (timeoutSec + 15) * 1000,
      onChildStart: (pid) => registerChildPgid(pid),
      onChildExit: (pid) => unregisterChildPgid(pid),
    });
  };

  let lastResult = await executeOnce();
  let connRetries = 0;
  let cancelRetries = 0;

  while (lastResult.exitCode === 75 && connRetries < 3) {
    ctx.breaker?.recordProviderFailure(providerName, 75, null);
    ctx.ledger.recordProviderEvent(
      providerName,
      "FAILURE",
      75,
      `connection_lost retry ${connRetries + 1}`,
    );
    const baseMs = backoffBase[connRetries] ?? 45_000;
    const jitterMs = Math.round(baseMs * (0.5 + Math.random() * 0.5));
    if (jitterMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, jitterMs));
    }
    connRetries += 1;
    lastResult = await executeOnce();
  }

  if (lastResult.exitCode === 143 || lastResult.timedOut) {
    const statusRes = await runSubprocess({
      cmd: "git",
      args: ["status", "--porcelain"],
      cwd: worktree.worktreePath,
      env: buildNonInteractiveEnv(),
      timeoutMs: 10_000,
    });
    const hasMeaningfulDiff = statusRes.stdout
      .split("\n")
      .some((l) => l.trim().length > 0 && !l.includes(".nightshift-"));

    if (!hasMeaningfulDiff && cancelRetries < 1) {
      cancelRetries += 1;
      await rollbackWorktree(worktree.worktreePath, worktree.baseRef);
      writeFileSync(promptFile, promptText, "utf8");
      lastResult = await executeOnce();
    }
  }

  const exitCode = lastResult.exitCode ?? 1;
  if (exitCode === 0) {
    ctx.breaker?.recordProviderSuccess(providerName);
  } else if (exitCode === 1 || exitCode === 2) {
    ctx.breaker?.recordProviderFailure(providerName, exitCode, null);
    ctx.ledger.recordProviderEvent(
      providerName,
      "ERROR",
      exitCode,
      exitCode === 2 ? "bad_flag" : "permission_or_provider_error",
    );
    await rollbackWorktree(worktree.worktreePath, worktree.baseRef);
  }

  const parsedResult = readJsonIfExists<TirionResultJson>(resultFile) ?? {};
  const sessionId =
    parsedResult.session_id ??
    opts.tirionSessionId ??
    `session-${evidence.taskId}-${attempt}`;
  const usageTokens = parsedResult.usage?.total_tokens;
  const tirionSummary =
    parsedResult.final_text ??
    parsedResult.outcome ??
    (exitCode === 0 ? "completed" : `exit_code=${exitCode}`);

  const diff = await captureDiffMetrics(worktree.worktreePath, worktree.baseRef);

  const proposal = PatchProposalSchema.parse({
    taskId: evidence.taskId,
    attempt,
    worktreePath: worktree.worktreePath,
    branchName: worktree.branchName,
    baseSha: worktree.baseSha,
    diffHash: diff.diffHash,
    tirionSessionId: sessionId,
    tirionExitCode: exitCode,
    touchedFiles: diff.touchedFiles,
    linesAdded: diff.linesAdded,
    linesRemoved: diff.linesRemoved,
    unifiedDiff: diff.unifiedDiff,
    tirionSummary,
    ...(usageTokens !== undefined ? { usageTokens } : {}),
  });

  const artifactPath = writeContentAddressedArtifact(ctx.artifactsDir, proposal);
  ctx.ledger.updateTaskWorktreeAndSession(
    evidence.taskId,
    worktree.worktreePath,
    worktree.branchName,
    sessionId,
  );
  ctx.ledger.updateTaskPhase(evidence.taskId, "PATCHING", {
    attemptCount: attempt,
    checkpointPath: artifactPath,
  });

  ctx.logger?.log({
    shiftId: ctx.shiftId,
    role: "PATCHER",
    taskId: evidence.taskId,
    step: "PHASE_PATCHING",
    checkpointHash: diff.diffHash.slice(0, 8),
    durationMs: Date.now() - startedAt,
    exitCode,
    verdict: exitCode === 0 ? "PATCH_PROPOSED" : "PATCH_FAILED",
    meta: {
      attempt,
      touchedFiles: diff.touchedFiles,
      linesAdded: diff.linesAdded,
      linesRemoved: diff.linesRemoved,
      sessionId,
    },
  });

  return proposal;
}
