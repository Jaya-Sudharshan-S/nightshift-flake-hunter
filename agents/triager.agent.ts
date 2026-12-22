import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type CodeSlice,
  type DiagnosisPacket,
  DiagnosisPacketSchema,
  type FlakeClass,
  type FlakeEvidence,
  type SonarIssue,
  SonarIssueSchema,
  writeContentAddressedArtifact,
} from "./contracts.js";
import { resolvePythonBinary } from "./runner.agent.js";
import { readJsonIfExists } from "../orchestrator/checkpoint-saver.js";
import {
  CircuitBreakerRegistry,
  computeBackoffMs,
} from "../orchestrator/circuit-breaker.js";
import type { NightShiftLogger } from "../orchestrator/logger.js";
import { buildNonInteractiveEnv, runSubprocess } from "../orchestrator/subprocess.js";
import type { NightShiftLedger } from "../state/ledger.js";

export type TriageLlmClient = (prompt: string, model: string) => Promise<string>;

export interface TriageContext {
  shiftId: string;
  repoPath: string;
  artifactsDir: string;
  ledger: NightShiftLedger;
  logger?: NightShiftLogger;
  breaker?: CircuitBreakerRegistry;
  primaryModel?: string;
  fallbackModel?: string;
  sonarToken?: string;
  targetSonarKey?: string;
  llmClient?: TriageLlmClient;
}

const AST_SLICE_SCRIPT = `
import ast, json, sys
from pathlib import Path

file_path = Path(sys.argv[1])
target_func = sys.argv[2] if len(sys.argv) > 2 else ""
max_lines = int(sys.argv[3]) if len(sys.argv) > 3 else 120

if not file_path.exists():
    print(json.dumps([]))
    raise SystemExit(0)

lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
try:
    tree = ast.parse("\\n".join(lines))
except SyntaxError:
    print(json.dumps([]))
    raise SystemExit(0)

slices = []
for node in ast.walk(tree):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        if target_func and node.name != target_func:
            continue
        start = max(1, getattr(node, "lineno", 1))
        end = min(len(lines), getattr(node, "end_lineno", start))
        if end - start + 1 > max_lines:
            end = start + max_lines - 1
        slices.append({
            "startLine": start,
            "endLine": end,
            "content": "\\n".join(lines[start - 1 : end]),
        })
        if target_func:
            break

if not slices and lines:
    end = min(len(lines), max_lines)
    slices.append({
        "startLine": 1,
        "endLine": end,
        "content": "\\n".join(lines[:end]),
    })

print(json.dumps(slices))
`.trim();

function extractSuspectPathsFromTraceback(
  traceback: string,
  repoPath: string,
): Array<{ relPath: string; funcName: string }> {
  const results: Array<{ relPath: string; funcName: string }> = [];
  const seen = new Set<string>();
  const regex = /File "([^"]+\.py)", line (\d+), in ([A-Za-z0-9_]+)/g;
  const normRoot = repoPath.replaceAll("\\", "/").replace(/\/+$/, "");

  for (const match of traceback.matchAll(regex)) {
    const rawFile = (match[1] ?? "").replaceAll("\\", "/");
    const funcName = match[3] ?? "";
    let relPath = rawFile;
    if (rawFile.startsWith(`${normRoot}/`)) {
      relPath = rawFile.slice(normRoot.length + 1);
    }
    if (
      relPath.startsWith("app/") &&
      existsSync(join(repoPath, relPath)) &&
      !seen.has(`${relPath}:${funcName}`)
    ) {
      seen.add(`${relPath}:${funcName}`);
      results.push({ relPath, funcName });
    }
  }
  return results;
}

async function extractAstSlices(
  repoPath: string,
  relPath: string,
  targetFunc: string,
  maxLines: number = 120,
): Promise<CodeSlice[]> {
  const absPath = join(repoPath, relPath);
  if (!existsSync(absPath)) {
    return [];
  }
  const res = await runSubprocess({
    cmd: resolvePythonBinary(repoPath),
    args: ["-c", AST_SLICE_SCRIPT, absPath, targetFunc, String(maxLines)],
    cwd: repoPath,
    env: buildNonInteractiveEnv(),
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(res.stdout) as Array<{
      startLine: number;
      endLine: number;
      content: string;
    }>;
    return parsed.map((item) => ({
      file: relPath,
      startLine: item.startLine,
      endLine: item.endLine,
      content: item.content,
    }));
  } catch {
    return [];
  }
}

async function collectGitBlameSummary(
  repoPath: string,
  slices: readonly CodeSlice[],
): Promise<string> {
  const summaries: string[] = [];
  const seenFiles = new Set<string>();

  for (const slice of slices) {
    if (!seenFiles.has(slice.file)) {
      seenFiles.add(slice.file);
      const logRes = await runSubprocess({
        cmd: "git",
        args: ["log", "-n", "3", "--oneline", "--", slice.file],
        cwd: repoPath,
        env: buildNonInteractiveEnv(),
        timeoutMs: 15_000,
      });
      if (logRes.exitCode === 0 && logRes.stdout.trim()) {
        summaries.push(`[git log ${slice.file}]\n${logRes.stdout.trim()}`);
      }
    }

    const blameRes = await runSubprocess({
      cmd: "git",
      args: [
        "blame",
        "-L",
        `${slice.startLine},${slice.endLine}`,
        "--",
        slice.file,
      ],
      cwd: repoPath,
      env: buildNonInteractiveEnv(),
      timeoutMs: 15_000,
    });
    if (blameRes.exitCode === 0 && blameRes.stdout.trim()) {
      const topLines = blameRes.stdout.trim().split("\n").slice(0, 10).join("\n");
      summaries.push(`[git blame ${slice.file}:${slice.startLine}-${slice.endLine}]\n${topLines}`);
    }
  }

  return summaries.join("\n\n");
}

async function fetchPrePatchSonarIssues(
  suspectFiles: readonly string[],
  ctx: TriageContext,
): Promise<SonarIssue[]> {
  const token = ctx.sonarToken ?? process.env.SONAR_TOKEN ?? "";
  const projectKey = ctx.targetSonarKey ?? process.env.TARGET_SONAR_KEY ?? "";
  if (!token || !projectKey || suspectFiles.length === 0) {
    return [];
  }

  const encodedPaths = encodeURIComponent(
    suspectFiles.map((file) => `${projectKey}:${file}`).join(","),
  );
  const url = `https://sonarcloud.io/api/issues/search?componentKeys=${encodeURIComponent(projectKey)}&statuses=OPEN,CONFIRMED&files=${encodedPaths}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!response.ok) {
      ctx.logger?.log({
        shiftId: ctx.shiftId,
        role: "TRIAGER",
        taskId: "sonar-fetch",
        step: "SONAR_PREPATCH_WARN",
        checkpointHash: "--------",
        durationMs: 0,
        exitCode: response.status,
        verdict: "DEGRADED",
        meta: { status: response.status },
      });
      return [];
    }

    const body = (await response.json()) as { issues?: unknown[] };
    const issues: SonarIssue[] = [];
    for (const raw of body.issues ?? []) {
      const parsed = SonarIssueSchema.safeParse(raw);
      if (parsed.success) {
        issues.push(parsed.data);
      }
    }
    return issues;
  } catch (err) {
    ctx.logger?.log({
      shiftId: ctx.shiftId,
      role: "TRIAGER",
      taskId: "sonar-fetch",
      step: "SONAR_PREPATCH_WARN",
      checkpointHash: "--------",
      durationMs: 0,
      exitCode: 1,
      verdict: "DEGRADED",
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    return [];
  }
}

export function classifyFlakeDeterministic(
  evidence: FlakeEvidence,
  traceback: string,
): FlakeClass {
  if (evidence.polluterNodeId) {
    return "ORDER_POLLUTION";
  }
  const text = `${evidence.nodeId} ${traceback}`.toLowerCase();
  if (
    evidence.regimes.stressed.failed > 0 &&
    evidence.regimes.isolated.failed === 0 &&
    (text.includes("utc") || text.includes("tz") || text.includes("cutoff") || text.includes("ttl"))
  ) {
    return "CLOCK_TZ";
  }
  if (
    text.includes("address already in use") ||
    text.includes("18991") ||
    text.includes("pulsequeue_export.csv") ||
    text.includes("/tmp/")
  ) {
    return "IO_PORT_LEAK";
  }
  if (text.includes("sleep") || text.includes("flush") || text.includes("retry") || text.includes("timeout")) {
    return "TIMING_RACE";
  }
  if (text.includes("random") || text.includes("promo") || text.includes("backoff") || text.includes("unique")) {
    return "UNSEEDED_RANDOM";
  }
  return evidence.classificationHint;
}

export function computePriorityScore(
  evidence: FlakeEvidence,
  sonarIssues: readonly SonarIssue[],
  suspectFiles: readonly string[],
): number {
  const blastRadiusNorm = Math.min(1, suspectFiles.length / 4);
  return (
    50 * evidence.failureRate +
    (sonarIssues.length > 0 ? 20 : 0) +
    (evidence.polluterNodeId ? 15 : 0) +
    15 * blastRadiusNorm
  );
}

function buildHeuristicHypothesis(flakeClass: FlakeClass, evidence: FlakeEvidence): string {
  switch (flakeClass) {
    case "TIMING_RACE":
      return `Test ${evidence.nodeId} relies on a fixed sleep barrier instead of awaiting deterministic completion.`;
    case "UNSEEDED_RANDOM":
      return `Test ${evidence.nodeId} exercises unseeded randomness without deterministic seeding or injectable RNG.`;
    case "ORDER_POLLUTION":
      return `Test ${evidence.nodeId} depends on module-level shared state polluted by ${evidence.polluterNodeId ?? "an earlier test"}.`;
    case "CLOCK_TZ":
      return `Test ${evidence.nodeId} mixes naive local time with UTC timestamps or depends on wall-clock boundaries.`;
    case "IO_PORT_LEAK":
      return `Test ${evidence.nodeId} collides on a hardcoded TCP port or shared fixed temp file path across parallel workers.`;
    default:
      return `Intermittent failure in ${evidence.nodeId} observed (${evidence.baselineFails}/${evidence.baselineRuns} fails).`;
  }
}

export async function triageFlake(
  evidence: FlakeEvidence,
  ctx: TriageContext,
): Promise<DiagnosisPacket> {
  const startedAt = Date.now();
  const tracebackDoc = readJsonIfExists<{ traceback?: string }>(
    evidence.tracebackArtifactPath,
  );
  const traceback = tracebackDoc?.traceback ?? "";

  const targetFunc = evidence.nodeId.split("::").pop() ?? "";
  const testSlices = await extractAstSlices(
    ctx.repoPath,
    evidence.moduleFile,
    targetFunc,
    120,
  );

  const conftestCandidates = [
    join(dirname(evidence.moduleFile), "conftest.py").replaceAll("\\", "/"),
    "tests/conftest.py",
  ];
  const seenConftest = new Set<string>();
  const fixtureSlices: CodeSlice[] = [];
  for (const rel of conftestCandidates) {
    if (!seenConftest.has(rel) && existsSync(join(ctx.repoPath, rel))) {
      seenConftest.add(rel);
      fixtureSlices.push(...(await extractAstSlices(ctx.repoPath, rel, "", 120)));
    }
  }

  const sutRefs = extractSuspectPathsFromTraceback(traceback, ctx.repoPath);
  const sutSlices: CodeSlice[] = [];
  for (const ref of sutRefs) {
    sutSlices.push(
      ...(await extractAstSlices(ctx.repoPath, ref.relPath, ref.funcName, 120)),
    );
  }

  const codeSlices = [...testSlices, ...fixtureSlices, ...sutSlices];
  const suspectFiles = Array.from(
    new Set([
      evidence.moduleFile,
      ...sutRefs.map((r) => r.relPath),
    ]),
  );

  const gitBlameSummary = await collectGitBlameSummary(ctx.repoPath, codeSlices);
  const sonarIssues = await fetchPrePatchSonarIssues(suspectFiles, ctx);
  const deterministicClass = classifyFlakeDeterministic(evidence, traceback);
  const priorityScore = computePriorityScore(evidence, sonarIssues, suspectFiles);

  const fallbackPacket: DiagnosisPacket = DiagnosisPacketSchema.parse({
    taskId: evidence.taskId,
    nodeId: evidence.nodeId,
    flakeClass: deterministicClass,
    confidence: 0.85,
    rootCauseHypothesis: buildHeuristicHypothesis(deterministicClass, evidence),
    suspectFiles,
    codeSlices,
    gitBlameSummary,
    sonarIssues,
    ...(evidence.polluterNodeId ? { polluterNodeId: evidence.polluterNodeId } : {}),
    priorityScore,
  });

  let finalPacket = fallbackPacket;

  if (ctx.llmClient !== undefined) {
    const breaker = ctx.breaker ?? new CircuitBreakerRegistry();
    const primary = ctx.primaryModel ?? process.env.PRIMARY_LLM_MODEL ?? "gpt-4o-mini";
    const fallback = ctx.fallbackModel ?? process.env.FALLBACK_LLM_MODEL ?? "gpt-4o-mini";
    const prompt = JSON.stringify({
      instruction: "Return strict JSON matching DiagnosisPacketSchema.",
      evidence,
      deterministicClass,
      suspectFiles,
      codeSlices,
      sonarIssues,
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      const model = breaker.selectProvider(primary, fallback);
      if (model === null) {
        break;
      }
      try {
        const rawResponse = await ctx.llmClient(prompt, model);
        const parsed = DiagnosisPacketSchema.parse(JSON.parse(rawResponse));
        finalPacket = {
          ...parsed,
          priorityScore,
          sonarIssues,
        };
        breaker.recordProviderSuccess(model);
        break;
      } catch {
        breaker.recordProviderFailure(model, 75, 503);
        const delayMs = Math.min(200, computeBackoffMs(attempt));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  const artifactPath = writeContentAddressedArtifact(ctx.artifactsDir, finalPacket);

  ctx.ledger.upsertFlakeTask({
    taskId: finalPacket.taskId,
    shiftId: ctx.shiftId,
    nodeId: finalPacket.nodeId,
    moduleFile: evidence.moduleFile,
    flakeClass: finalPacket.flakeClass,
    baselineFails: evidence.baselineFails,
    baselineRuns: evidence.baselineRuns,
    priorityScore: finalPacket.priorityScore,
    phase: "TRIAGED",
    checkpointPath: artifactPath,
  });

  ctx.logger?.log({
    shiftId: ctx.shiftId,
    role: "TRIAGER",
    taskId: finalPacket.taskId,
    step: "PHASE_TRIAGED",
    checkpointHash: "--------",
    durationMs: Date.now() - startedAt,
    exitCode: 0,
    verdict: finalPacket.flakeClass,
    meta: {
      priorityScore: finalPacket.priorityScore,
      suspectFiles: finalPacket.suspectFiles,
      sonarIssues: finalPacket.sonarIssues.length,
      artifactPath,
    },
  });

  return finalPacket;
}
