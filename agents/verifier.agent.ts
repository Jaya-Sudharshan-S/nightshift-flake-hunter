import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type AntiHackReport,
  AntiHackReportSchema,
  type DiagnosisPacket,
  type FlakeEvidence,
  type PatchProposal,
  type VerificationVerdict,
  VerificationVerdictSchema,
  writeContentAddressedArtifact,
} from "./contracts.js";
import { removeWorktree, rollbackWorktree } from "./patcher.agent.js";
import {
  type FullRegressionResult,
  resolvePythonBinary,
  runFullRegression,
  runTargetedStress50,
  type Stress50Result,
} from "./runner.agent.js";
import {
  CircuitBreakerRegistry,
  MAX_REMEDIATION_ATTEMPTS,
} from "../orchestrator/circuit-breaker.js";
import type { NightShiftLogger } from "../orchestrator/logger.js";
import { buildNonInteractiveEnv, runSubprocess } from "../orchestrator/subprocess.js";
import type { NightShiftLedger } from "../state/ledger.js";

export interface VerifierContext {
  shiftId: string;
  hunterRepoRoot: string;
  targetRepoPath: string;
  artifactsDir: string;
  ledger: NightShiftLedger;
  logger?: NightShiftLogger;
  breaker?: CircuitBreakerRegistry;
  sonarOrg?: string;
  sonarToken?: string;
  targetSonarKey?: string;
  sonarScannerCmd?: string;
  sonarPollIntervalMs?: number;
  sonarPollMaxMs?: number;
  skipSonarPush?: boolean;
  stressRunner?: (
    repoPath: string,
    nodeId: string,
    moduleFile: string,
    artifactsDir?: string,
  ) => Promise<Stress50Result>;
  regressionRunner?: (
    repoPath: string,
    artifactsDir?: string,
  ) => Promise<FullRegressionResult>;
}

interface SonarSevereIssue {
  file: string;
  line: number;
  rule: string;
  severity: string;
  message: string;
}

const SEVERE_SONAR_LEVELS = new Set(["BLOCKER", "CRITICAL", "MAJOR"]);

function computeAllowedFiles(
  evidence: FlakeEvidence,
  diagnosis: DiagnosisPacket,
): string[] {
  const testDir = dirname(evidence.moduleFile).replaceAll("\\", "/");
  const candidates = [
    evidence.moduleFile,
    testDir === "." ? "conftest.py" : `${testDir}/conftest.py`,
    "tests/conftest.py",
    ...diagnosis.suspectFiles,
  ];
  return Array.from(new Set(candidates.filter((p) => p.trim().length > 0)));
}

function parseCeTaskIdFromReport(reportPath: string): string | null {
  if (!existsSync(reportPath)) {
    return null;
  }
  const content = readFileSync(reportPath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith("ceTaskId=")) {
      const id = line.slice("ceTaskId=".length).trim();
      return id.length > 0 ? id : null;
    }
  }
  return null;
}

function findPersistedCeTaskId(
  ledger: NightShiftLedger,
  shiftId: string,
  taskId: string,
): string | null {
  const tasks = ledger.listTasksByShift(shiftId);
  const match = tasks.find((t) => t.task_id === taskId);
  return match?.ce_task_id ?? null;
}

async function runAntiHackGuard(
  proposal: PatchProposal,
  evidence: FlakeEvidence,
  allowedFiles: readonly string[],
  ctx: VerifierContext,
): Promise<{ exitCode: number | null; report: AntiHackReport }> {
  const guardScript = join(ctx.hunterRepoRoot, "verifiers", "anti_hack_guard.py");
  const pythonBin = resolvePythonBinary(ctx.hunterRepoRoot);

  const res = await runSubprocess({
    cmd: pythonBin,
    args: [
      guardScript,
      "--worktree",
      proposal.worktreePath,
      "--base-ref",
      proposal.baseSha,
      "--target-nodeid",
      evidence.nodeId,
      "--allowed-files",
      allowedFiles.join(","),
    ],
    cwd: ctx.hunterRepoRoot,
    env: buildNonInteractiveEnv(),
    timeoutMs: 30_000,
  });

  try {
    const parsed = AntiHackReportSchema.parse(JSON.parse(res.stdout));
    return { exitCode: res.exitCode, report: parsed };
  } catch {
    return {
      exitCode: res.exitCode ?? 1,
      report: {
        passed: false,
        checks: [
          {
            name: "ANTI_HACK_RUNNER",
            passed: false,
            detail: res.stderr || res.stdout || "Invalid JSON from anti_hack_guard.py",
          },
        ],
        violations: [
          res.stderr || res.stdout || "Invalid JSON from anti_hack_guard.py",
        ],
      },
    };
  }
}

async function fetchSonarJson<T>(
  url: string,
  token: string,
  timeoutMs: number = 15_000,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`SonarCloud HTTP ${response.status} for ${url}`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function pollCeTask(
  ceTaskId: string,
  token: string,
  pollIntervalMs: number,
  pollMaxMs: number,
): Promise<"SUCCESS" | "FAILED" | "CANCELED" | "TIMEOUT"> {
  const deadline = Date.now() + pollMaxMs;
  const url = `https://sonarcloud.io/api/ce/task?id=${encodeURIComponent(ceTaskId)}`;

  while (Date.now() < deadline) {
    const body = await fetchSonarJson<{ task?: { status?: string } }>(url, token);
    const status = body.task?.status ?? "";
    if (status === "SUCCESS") {
      return "SUCCESS";
    }
    if (status === "FAILED") {
      return "FAILED";
    }
    if (status === "CANCELED") {
      return "CANCELED";
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return "TIMEOUT";
}

async function commitAndPushBranch(
  proposal: PatchProposal,
  evidence: FlakeEvidence,
  diagnosis: DiagnosisPacket,
  allowedFiles: readonly string[],
): Promise<{ ok: boolean; error?: string }> {
  const filesToStage = proposal.touchedFiles.filter((file) =>
    allowedFiles.includes(file),
  );
  if (filesToStage.length === 0) {
    return { ok: false, error: "No allowed modified files to commit." };
  }

  const addRes = await runSubprocess({
    cmd: "git",
    args: ["add", "--", ...filesToStage],
    cwd: proposal.worktreePath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 15_000,
  });
  if (addRes.exitCode !== 0) {
    return { ok: false, error: addRes.stderr || addRes.stdout };
  }

  const commitMsg = `fix(flake): ${evidence.nodeId} (${diagnosis.flakeClass})`;
  const commitRes = await runSubprocess({
    cmd: "git",
    args: ["commit", "-m", commitMsg],
    cwd: proposal.worktreePath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 15_000,
  });
  if (commitRes.exitCode !== 0 && !commitRes.stdout.includes("nothing to commit")) {
    return { ok: false, error: commitRes.stderr || commitRes.stdout };
  }

  const pushRes = await runSubprocess({
    cmd: "git",
    args: ["push", "-u", "origin", proposal.branchName],
    cwd: proposal.worktreePath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 60_000,
  });
  if (pushRes.exitCode !== 0) {
    return { ok: false, error: pushRes.stderr || pushRes.stdout };
  }
  return { ok: true };
}

function finalizeVerdict(
  verdict: VerificationVerdict,
  ctx: VerifierContext,
  startedAt: number,
): VerificationVerdict {
  const parsed = VerificationVerdictSchema.parse(verdict);
  const artifactPath = writeContentAddressedArtifact(ctx.artifactsDir, parsed);

  const nextPhase =
    parsed.status === "VERIFIED"
      ? "REPORTING"
      : parsed.status === "QUARANTINE"
        ? "QUARANTINED"
        : "PATCHING";

  ctx.ledger.updateTaskPhase(parsed.taskId, nextPhase, {
    checkpointPath: artifactPath,
    attemptCount: parsed.attempt,
    ...(parsed.status === "QUARANTINE" && parsed.failureReason
      ? { quarantineReason: parsed.failureReason }
      : {}),
  });

  ctx.logger?.log({
    shiftId: ctx.shiftId,
    role: "VERIFIER",
    taskId: parsed.taskId,
    step: "PHASE_VERIFYING",
    checkpointHash: "--------",
    durationMs: Date.now() - startedAt,
    exitCode: parsed.status === "VERIFIED" ? 0 : 1,
    verdict: parsed.status,
    meta: {
      attempt: parsed.attempt,
      antiHackPassed: parsed.antiHack.passed,
      fullSuitePassed: parsed.fullSuitePassed,
      sonarGateStatus: parsed.sonarGateStatus,
      sonarNewIssues: parsed.sonarNewIssues,
      failureReason: parsed.failureReason,
    },
  });

  return parsed;
}

export async function verifyPatch(
  proposal: PatchProposal,
  evidence: FlakeEvidence,
  diagnosis: DiagnosisPacket,
  ctx: VerifierContext,
): Promise<VerificationVerdict> {
  const startedAt = Date.now();
  const breaker = ctx.breaker ?? new CircuitBreakerRegistry();
  const allowedFiles = computeAllowedFiles(evidence, diagnosis);
  const canRetry = proposal.attempt < MAX_REMEDIATION_ATTEMPTS;

  // Gate 1: Deterministic Anti-Hack Guard
  const guard = await runAntiHackGuard(proposal, evidence, allowedFiles, ctx);
  if (guard.exitCode !== 0 || !guard.report.passed) {
    const reason = `Anti-hack guard failed: ${guard.report.violations.join("; ")}`;
    if (!canRetry) {
      await rollbackWorktree(proposal.worktreePath, proposal.baseSha);
    }
    return finalizeVerdict(
      {
        taskId: proposal.taskId,
        attempt: proposal.attempt,
        status: canRetry ? "RETRY_PATCH" : "QUARANTINE",
        antiHack: guard.report,
        fullSuitePassed: false,
        sonarNewIssues: 0,
        failureReason: reason,
      },
      ctx,
      startedAt,
    );
  }

  // Gate 2: 50-Run Targeted Stress Suite + Full Regression
  const stressFn = ctx.stressRunner ?? runTargetedStress50;
  const stress = await stressFn(
    proposal.worktreePath,
    evidence.nodeId,
    evidence.moduleFile,
    ctx.artifactsDir,
  );
  if (stress.passed < stress.total || stress.failed > 0) {
    const reason = `Stress50 failed: ${stress.passed}/${stress.total} passed (isolated=${stress.isolated.failed}f, shuffled=${stress.shuffled.failed}f, parallel=${stress.parallel.failed}f, seeds=${stress.failingSeeds.join(",")})`;
    if (!canRetry) {
      await rollbackWorktree(proposal.worktreePath, proposal.baseSha);
    }
    return finalizeVerdict(
      {
        taskId: proposal.taskId,
        attempt: proposal.attempt,
        status: canRetry ? "RETRY_PATCH" : "QUARANTINE",
        antiHack: guard.report,
        stress50: {
          passed: stress.passed,
          failed: stress.failed,
          total: stress.total,
          failingSeeds: stress.failingSeeds,
        },
        fullSuitePassed: false,
        sonarNewIssues: 0,
        failureReason: reason,
      },
      ctx,
      startedAt,
    );
  }

  const regFn = ctx.regressionRunner ?? runFullRegression;
  const regression = await regFn(proposal.worktreePath, ctx.artifactsDir);
  if (!regression.passed) {
    const reason = `Full regression failed: ${regression.summary}`;
    if (!canRetry) {
      await rollbackWorktree(proposal.worktreePath, proposal.baseSha);
    }
    return finalizeVerdict(
      {
        taskId: proposal.taskId,
        attempt: proposal.attempt,
        status: canRetry ? "RETRY_PATCH" : "QUARANTINE",
        antiHack: guard.report,
        stress50: {
          passed: stress.passed,
          failed: stress.failed,
          total: stress.total,
          failingSeeds: stress.failingSeeds,
        },
        fullSuitePassed: false,
        fullSuiteSummary: regression.summary,
        sonarNewIssues: 0,
        failureReason: reason,
      },
      ctx,
      startedAt,
    );
  }

  // Gate 3: SonarQube Cloud Real Branch Scan & Quality Gate
  const sonarToken = ctx.sonarToken ?? process.env.SONAR_TOKEN ?? "";
  const sonarOrg = ctx.sonarOrg ?? process.env.SONAR_ORG ?? "";
  const targetSonarKey = ctx.targetSonarKey ?? process.env.TARGET_SONAR_KEY ?? "";

  if (!sonarToken || !sonarOrg || !targetSonarKey || breaker.shouldDeferSonar()) {
    return finalizeVerdict(
      {
        taskId: proposal.taskId,
        attempt: proposal.attempt,
        status: "RETRY_PATCH",
        antiHack: guard.report,
        stress50: {
          passed: stress.passed,
          failed: stress.failed,
          total: stress.total,
          failingSeeds: stress.failingSeeds,
        },
        fullSuitePassed: true,
        fullSuiteSummary: regression.summary,
        sonarBranchName: proposal.branchName,
        sonarGateStatus: "DEFERRED",
        sonarNewIssues: 0,
        failureReason:
          "SonarQube verification deferred (missing credentials or circuit breaker open).",
      },
      ctx,
      startedAt,
    );
  }

  let ceTaskId = findPersistedCeTaskId(ctx.ledger, ctx.shiftId, proposal.taskId);
  if (ceTaskId === null && !ctx.skipSonarPush) {
    const pushRes = await commitAndPushBranch(
      proposal,
      evidence,
      diagnosis,
      allowedFiles,
    );
    if (!pushRes.ok) {
      return finalizeVerdict(
        {
          taskId: proposal.taskId,
          attempt: proposal.attempt,
          status: canRetry ? "RETRY_PATCH" : "QUARANTINE",
          antiHack: guard.report,
          stress50: {
            passed: stress.passed,
            failed: stress.failed,
            total: stress.total,
            failingSeeds: stress.failingSeeds,
          },
          fullSuitePassed: true,
          fullSuiteSummary: regression.summary,
          sonarBranchName: proposal.branchName,
          sonarNewIssues: 0,
          failureReason: `Git commit/push failed before Sonar scan: ${pushRes.error ?? "unknown"}`,
        },
        ctx,
        startedAt,
      );
    }

    const scannerCmd = ctx.sonarScannerCmd ?? "sonar-scanner";
    const scanRes = await runSubprocess({
      cmd: scannerCmd,
      args: [
        `-Dsonar.organization=${sonarOrg}`,
        `-Dsonar.projectKey=${targetSonarKey}`,
        `-Dsonar.branch.name=${proposal.branchName}`,
        "-Dsonar.python.version=3.12",
        "-Dsonar.scm.provider=git",
      ],
      cwd: proposal.worktreePath,
      env: buildNonInteractiveEnv({ SONAR_TOKEN: sonarToken }),
      timeoutMs: 180_000,
    });

    if (scanRes.timedOut || scanRes.exitCode !== 0) {
      breaker.recordSonarTimeout();
      return finalizeVerdict(
        {
          taskId: proposal.taskId,
          attempt: proposal.attempt,
          status: "RETRY_PATCH",
          antiHack: guard.report,
          stress50: {
            passed: stress.passed,
            failed: stress.failed,
            total: stress.total,
            failingSeeds: stress.failingSeeds,
          },
          fullSuitePassed: true,
          fullSuiteSummary: regression.summary,
          sonarBranchName: proposal.branchName,
          sonarGateStatus: "DEFERRED",
          sonarNewIssues: 0,
          failureReason: `sonar-scanner failed (exit=${scanRes.exitCode}, timedOut=${scanRes.timedOut})`,
        },
        ctx,
        startedAt,
      );
    }

    ceTaskId = parseCeTaskIdFromReport(
      join(proposal.worktreePath, ".scannerwork", "report-task.txt"),
    );
    if (ceTaskId !== null) {
      ctx.ledger.saveTaskCeTaskId(proposal.taskId, ceTaskId);
    }
  }

  if (ceTaskId === null) {
    return finalizeVerdict(
      {
        taskId: proposal.taskId,
        attempt: proposal.attempt,
        status: "RETRY_PATCH",
        antiHack: guard.report,
        stress50: {
          passed: stress.passed,
          failed: stress.failed,
          total: stress.total,
          failingSeeds: stress.failingSeeds,
        },
        fullSuitePassed: true,
        fullSuiteSummary: regression.summary,
        sonarBranchName: proposal.branchName,
        sonarGateStatus: "DEFERRED",
        sonarNewIssues: 0,
        failureReason: "Missing ceTaskId from .scannerwork/report-task.txt",
      },
      ctx,
      startedAt,
    );
  }

  try {
    const ceOutcome = await pollCeTask(
      ceTaskId,
      sonarToken,
      ctx.sonarPollIntervalMs ?? 5_000,
      ctx.sonarPollMaxMs ?? 180_000,
    );
    if (ceOutcome !== "SUCCESS") {
      if (ceOutcome === "TIMEOUT") {
        breaker.recordSonarTimeout();
      }
      return finalizeVerdict(
        {
          taskId: proposal.taskId,
          attempt: proposal.attempt,
          status: ceOutcome === "TIMEOUT" ? "RETRY_PATCH" : canRetry ? "RETRY_PATCH" : "QUARANTINE",
          antiHack: guard.report,
          stress50: {
            passed: stress.passed,
            failed: stress.failed,
            total: stress.total,
            failingSeeds: stress.failingSeeds,
          },
          fullSuitePassed: true,
          fullSuiteSummary: regression.summary,
          sonarBranchName: proposal.branchName,
          sonarCeTaskId: ceTaskId,
          sonarGateStatus: ceOutcome,
          sonarNewIssues: 0,
          failureReason: `SonarQube Compute Engine task ended with status ${ceOutcome}`,
        },
        ctx,
        startedAt,
      );
    }

    const gateUrl = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(targetSonarKey)}&branch=${encodeURIComponent(proposal.branchName)}`;
    const gateBody = await fetchSonarJson<{
      projectStatus?: { status?: string };
    }>(gateUrl, sonarToken);
    const gateStatus = gateBody.projectStatus?.status ?? "ERROR";

    const issuesUrl = `https://sonarcloud.io/api/issues/search?componentKeys=${encodeURIComponent(targetSonarKey)}&branch=${encodeURIComponent(proposal.branchName)}&inNewCodePeriod=true`;
    const issuesBody = await fetchSonarJson<{
      issues?: Array<{
        component?: string;
        line?: number;
        rule?: string;
        severity?: string;
        message?: string;
      }>;
    }>(issuesUrl, sonarToken);

    const severeIssues: SonarSevereIssue[] = (issuesBody.issues ?? [])
      .filter((issue) => SEVERE_SONAR_LEVELS.has(issue.severity ?? ""))
      .map((issue) => ({
        file: issue.component ?? "",
        line: issue.line ?? 0,
        rule: issue.rule ?? "",
        severity: issue.severity ?? "",
        message: issue.message ?? "",
      }));

    breaker.recordSonarSuccess();

    if (gateStatus === "OK" && severeIssues.length === 0) {
      return finalizeVerdict(
        {
          taskId: proposal.taskId,
          attempt: proposal.attempt,
          status: "VERIFIED",
          antiHack: guard.report,
          stress50: {
            passed: stress.passed,
            failed: stress.failed,
            total: stress.total,
            failingSeeds: stress.failingSeeds,
          },
          fullSuitePassed: true,
          fullSuiteSummary: regression.summary,
          sonarBranchName: proposal.branchName,
          sonarCeTaskId: ceTaskId,
          sonarGateStatus: gateStatus,
          sonarNewIssues: 0,
        },
        ctx,
        startedAt,
      );
    }

    const issueSummary = severeIssues
      .map((i) => `${i.file}:${i.line} [${i.severity} ${i.rule}] ${i.message}`)
      .join("; ");
    const reason = `SonarQube Quality Gate=${gateStatus}, severeNewIssues=${severeIssues.length}: ${issueSummary}`;

    if (!canRetry) {
      await runSubprocess({
        cmd: "git",
        args: ["-C", ctx.targetRepoPath, "push", "origin", "--delete", proposal.branchName],
        cwd: ctx.targetRepoPath,
        env: buildNonInteractiveEnv(),
        timeoutMs: 30_000,
      });
      await removeWorktree(
        ctx.targetRepoPath,
        proposal.worktreePath,
        proposal.branchName,
        true,
      );
    }

    return finalizeVerdict(
      {
        taskId: proposal.taskId,
        attempt: proposal.attempt,
        status: canRetry ? "RETRY_PATCH" : "QUARANTINE",
        antiHack: guard.report,
        stress50: {
          passed: stress.passed,
          failed: stress.failed,
          total: stress.total,
          failingSeeds: stress.failingSeeds,
        },
        fullSuitePassed: true,
        fullSuiteSummary: regression.summary,
        sonarBranchName: proposal.branchName,
        sonarCeTaskId: ceTaskId,
        sonarGateStatus: gateStatus,
        sonarNewIssues: severeIssues.length,
        failureReason: reason,
      },
      ctx,
      startedAt,
    );
  } catch (err) {
    breaker.recordSonarTimeout();
    return finalizeVerdict(
      {
        taskId: proposal.taskId,
        attempt: proposal.attempt,
        status: "RETRY_PATCH",
        antiHack: guard.report,
        stress50: {
          passed: stress.passed,
          failed: stress.failed,
          total: stress.total,
          failingSeeds: stress.failingSeeds,
        },
        fullSuitePassed: true,
        fullSuiteSummary: regression.summary,
        sonarBranchName: proposal.branchName,
        sonarCeTaskId: ceTaskId,
        sonarGateStatus: "DEFERRED",
        sonarNewIssues: 0,
        failureReason: `SonarCloud API unreachable: ${err instanceof Error ? err.message : String(err)}`,
      },
      ctx,
      startedAt,
    );
  }
}
