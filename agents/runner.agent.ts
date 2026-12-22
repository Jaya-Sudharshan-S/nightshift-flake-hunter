import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type FlakeClass,
  type FlakeEvidence,
  FlakeEvidenceSchema,
  makeTaskId,
  type RegimeStats,
  writeContentAddressedArtifact,
} from "./contracts.js";
import { registerChildPgid, unregisterChildPgid } from "../orchestrator/boot-reconciler.js";
import type { NightShiftLogger } from "../orchestrator/logger.js";
import {
  buildNonInteractiveEnv,
  runSubprocess,
  type SubprocessResult,
} from "../orchestrator/subprocess.js";
import type { NightShiftLedger } from "../state/ledger.js";

export interface PytestJsonTestEntry {
  nodeid: string;
  outcome: string;
  call?: {
    longrepr?: string;
  };
  setup?: {
    longrepr?: string;
  };
}

export interface PytestJsonReport {
  tests?: PytestJsonTestEntry[];
  summary?: {
    passed?: number;
    failed?: number;
    total?: number;
    collected?: number;
  };
}

export interface RunnerContext {
  shiftId: string;
  repoPath: string;
  repoSha: string;
  artifactsDir: string;
  ledger?: NightShiftLedger;
  logger?: NightShiftLogger;
  baseSeed?: number;
}

export interface DiscoveryResult {
  confirmedFlaky: FlakeEvidence[];
  deterministicFailures: Array<{ nodeId: string; moduleFile: string }>;
  totalExecutions: number;
}

export interface Stress50Result {
  passed: number;
  failed: number;
  total: number;
  failingSeeds: number[];
  isolated: RegimeStats;
  shuffled: RegimeStats;
  parallel: RegimeStats;
}

export interface FullRegressionResult {
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  seed: number;
  passedCount: number;
  failedCount: number;
  totalCount: number;
  summary: string;
}

export function resolvePytestBinary(repoPath: string): string {
  const winVenv = join(repoPath, ".venv", "Scripts", "pytest.exe");
  if (existsSync(winVenv)) {
    return winVenv;
  }
  const posixVenv = join(repoPath, ".venv", "bin", "pytest");
  if (existsSync(posixVenv)) {
    return posixVenv;
  }
  return "pytest";
}

export function resolvePythonBinary(repoPath: string): string {
  const winVenv = join(repoPath, ".venv", "Scripts", "python.exe");
  if (existsSync(winVenv)) {
    return winVenv;
  }
  const posixVenv = join(repoPath, ".venv", "bin", "python");
  if (existsSync(posixVenv)) {
    return posixVenv;
  }
  return process.platform === "win32" ? "python" : "python3";
}

export function wilsonLowerBound95(successes: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  const z = 1.96;
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  return Math.max(0, (center - margin) / denom);
}

function deterministicSeed(base: number, index: number): number {
  return ((base + index * 2654435761) >>> 0) || 1;
}

function extractTraceback(entry: PytestJsonTestEntry | undefined): string {
  if (entry === undefined) {
    return "";
  }
  return entry.call?.longrepr ?? entry.setup?.longrepr ?? "";
}

function inferClassificationHint(
  nodeId: string,
  regimes: {
    isolated: RegimeStats;
    stressed: RegimeStats;
    shuffledModule: RegimeStats;
    parallel: RegimeStats;
  },
  traceback: string,
): FlakeClass {
  const lower = `${nodeId} ${traceback}`.toLowerCase();
  if (regimes.isolated.passed === regimes.isolated.total && regimes.shuffledModule.failed > 0) {
    return "ORDER_POLLUTION";
  }
  if (lower.includes("tz") || lower.includes("utc") || lower.includes("cutoff") || lower.includes("ttl")) {
    return "CLOCK_TZ";
  }
  if (lower.includes("address already in use") || lower.includes("18991") || lower.includes("pulsequeue_export.csv")) {
    return "IO_PORT_LEAK";
  }
  if (regimes.parallel.failed > regimes.isolated.failed) {
    return "IO_PORT_LEAK";
  }
  if (lower.includes("backoff") || lower.includes("unique") || lower.includes("random")) {
    return "UNSEEDED_RANDOM";
  }
  if (lower.includes("asyncio") || lower.includes("flush") || lower.includes("retry")) {
    return "TIMING_RACE";
  }
  return "UNKNOWN_FLAKY";
}

async function runPytestWithJsonReport(opts: {
  repoPath: string;
  scratchDir: string;
  pytestArgs: string[];
  seed?: number;
  dontReorganize?: boolean;
  tzOverride?: string;
  cpuJitter?: boolean;
  timeoutMs?: number;
}): Promise<{ result: SubprocessResult; report: PytestJsonReport }> {
  mkdirSync(opts.scratchDir, { recursive: true });
  const reportFile = join(
    opts.scratchDir,
    `pytest_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}.json`,
  );

  const args = [
    ...opts.pytestArgs,
    "--timeout=25",
    "--timeout-method=thread",
    "--json-report",
    `--json-report-file=${reportFile}`,
    "-q",
  ];
  if (opts.dontReorganize) {
    args.push("--randomly-dont-reorganize");
  } else if (opts.seed !== undefined) {
    args.push(`--randomly-seed=${opts.seed >>> 0}`);
  }

  const extraEnv: Record<string, string> = {};
  if (opts.tzOverride) {
    extraEnv.TZ = opts.tzOverride;
  }

  let jitterPromise: Promise<SubprocessResult> | undefined;
  if (opts.cpuJitter) {
    const pyBin = resolvePythonBinary(opts.repoPath);
    jitterPromise = runSubprocess({
      cmd: pyBin,
      args: ["-c", "import time; t=time.monotonic()+0.25\nwhile time.monotonic()<t: sum(range(500))"],
      cwd: opts.repoPath,
      env: buildNonInteractiveEnv(),
      timeoutMs: 5_000,
    });
  }

  try {
    const result = await runSubprocess({
      cmd: resolvePytestBinary(opts.repoPath),
      args,
      cwd: opts.repoPath,
      env: buildNonInteractiveEnv(extraEnv),
      timeoutMs: opts.timeoutMs ?? 60_000,
      onChildStart: (pid) => registerChildPgid(pid),
      onChildExit: (pid) => unregisterChildPgid(pid),
    });

    if (jitterPromise !== undefined) {
      await jitterPromise;
    }

    let report: PytestJsonReport = {};
    if (existsSync(reportFile)) {
      try {
        report = JSON.parse(readFileSync(reportFile, "utf8")) as PytestJsonReport;
      } catch {
        report = {};
      }
    }
    return { result, report };
  } finally {
    if (existsSync(reportFile)) {
      rmSync(reportFile, { force: true });
    }
  }
}

function recordExecutions(ctx: RunnerContext, count: number): void {
  if (ctx.ledger !== undefined && count > 0) {
    try {
      ctx.ledger.incrementTestExecutions(ctx.shiftId, count);
    } catch {
      // Shift row may not exist in standalone unit runs.
    }
  }
}

export async function bisectOrderPolluter(opts: {
  repoPath: string;
  scratchDir: string;
  targetNodeId: string;
  prefixNodeIds: string[];
}): Promise<string | undefined> {
  const candidates = opts.prefixNodeIds.filter((id) => id !== opts.targetNodeId);
  if (candidates.length === 0) {
    return undefined;
  }

  const failsWithSubset = async (subset: string[]): Promise<boolean> => {
    const { report } = await runPytestWithJsonReport({
      repoPath: opts.repoPath,
      scratchDir: opts.scratchDir,
      pytestArgs: [...subset, opts.targetNodeId],
      dontReorganize: true,
    });
    const targetEntry = (report.tests ?? []).find((t) => t.nodeid === opts.targetNodeId);
    return targetEntry !== undefined && targetEntry.outcome !== "passed";
  };

  if (!(await failsWithSubset(candidates))) {
    return undefined;
  }

  let lo = 0;
  let hi = candidates.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const leftHalf = candidates.slice(lo, mid + 1);
    if (await failsWithSubset(leftHalf)) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return candidates[lo];
}

export async function runDiscoveryAndDiagnosisSweeps(
  ctx: RunnerContext,
): Promise<DiscoveryResult> {
  const scratchDir = join(ctx.artifactsDir, "scratch");
  const baseSeed = ctx.baseSeed ?? 1001;
  let totalExecutions = 0;

  const discoveryStats = new Map<
    string,
    {
      moduleFile: string;
      passed: number;
      failed: number;
      failingSeeds: number[];
      lastTraceback: string;
    }
  >();

  // Stage 1: Discovery (N1 = 5: 3x loadscope, 2x worksteal)
  for (let i = 0; i < 5; i++) {
    const seed = deterministicSeed(baseSeed, i + 1);
    const dist = i < 3 ? "loadscope" : "worksteal";
    const { report } = await runPytestWithJsonReport({
      repoPath: ctx.repoPath,
      scratchDir,
      pytestArgs: ["-n", "4", "--dist", dist],
      seed,
    });
    const tests = report.tests ?? [];
    totalExecutions += tests.length;
    recordExecutions(ctx, tests.length);

    for (const entry of tests) {
      const moduleFile = entry.nodeid.split("::")[0] ?? entry.nodeid;
      const cur = discoveryStats.get(entry.nodeid) ?? {
        moduleFile,
        passed: 0,
        failed: 0,
        failingSeeds: [],
        lastTraceback: "",
      };
      if (entry.outcome === "passed") {
        cur.passed += 1;
      } else {
        cur.failed += 1;
        cur.failingSeeds.push(seed);
        const tb = extractTraceback(entry);
        if (tb) {
          cur.lastTraceback = tb;
        }
      }
      discoveryStats.set(entry.nodeid, cur);
    }
  }

  const confirmedFlaky: FlakeEvidence[] = [];
  const deterministicFailures: Array<{ nodeId: string; moduleFile: string }> = [];

  for (const [nodeId, stats] of discoveryStats.entries()) {
    if (stats.failed === 0) {
      continue;
    }

    if (stats.failed === 5) {
      let isolatedPasses = 0;
      for (let j = 0; j < 2; j++) {
        const { report } = await runPytestWithJsonReport({
          repoPath: ctx.repoPath,
          scratchDir,
          pytestArgs: [nodeId, "-n", "0"],
          dontReorganize: true,
        });
        totalExecutions += 1;
        recordExecutions(ctx, 1);
        const entry = (report.tests ?? []).find((t) => t.nodeid === nodeId);
        if (entry?.outcome === "passed") {
          isolatedPasses += 1;
        }
      }
      if (isolatedPasses === 0) {
        deterministicFailures.push({ nodeId, moduleFile: stats.moduleFile });
        continue;
      }
    }

    // Stage 2: 4-Regime Matrix (N2 = 20)
    const regimeA: RegimeStats = { passed: 0, failed: 0, total: 5, failingSeeds: [] };
    const regimeB: RegimeStats = { passed: 0, failed: 0, total: 5, failingSeeds: [] };
    const regimeC: RegimeStats = { passed: 0, failed: 0, total: 5, failingSeeds: [] };
    const regimeD: RegimeStats = { passed: 0, failed: 0, total: 5, failingSeeds: [] };

    let lastTraceback = stats.lastTraceback;
    let firstFailedOrderPrefix: string[] | undefined;

    // Regime A: 5x Isolated clean
    for (let i = 0; i < 5; i++) {
      const { report } = await runPytestWithJsonReport({
        repoPath: ctx.repoPath,
        scratchDir,
        pytestArgs: [nodeId, "-n", "0"],
        dontReorganize: true,
      });
      totalExecutions += 1;
      recordExecutions(ctx, 1);
      const entry = (report.tests ?? []).find((t) => t.nodeid === nodeId);
      if (entry?.outcome === "passed") {
        regimeA.passed += 1;
      } else {
        regimeA.failed += 1;
        const tb = extractTraceback(entry);
        if (tb) lastTraceback = tb;
      }
    }

    // Regime B: 5x Isolated TZ/CPU stress
    const regimeBConfigs: Array<{ tz?: string; cpu?: boolean }> = [
      { tz: "Pacific/Kiritimati" },
      { tz: "Pacific/Kiritimati" },
      { tz: "Pacific/Niue" },
      { cpu: true },
      { cpu: true },
    ];
    for (const cfg of regimeBConfigs) {
      const { report } = await runPytestWithJsonReport({
        repoPath: ctx.repoPath,
        scratchDir,
        pytestArgs: [nodeId, "-n", "0"],
        dontReorganize: true,
        tzOverride: cfg.tz,
        cpuJitter: cfg.cpu,
      });
      totalExecutions += 1;
      recordExecutions(ctx, 1);
      const entry = (report.tests ?? []).find((t) => t.nodeid === nodeId);
      if (entry?.outcome === "passed") {
        regimeB.passed += 1;
      } else {
        regimeB.failed += 1;
        const tb = extractTraceback(entry);
        if (tb) lastTraceback = tb;
      }
    }

    // Regime C: 5x Shuffled module
    for (let i = 0; i < 5; i++) {
      const seed = deterministicSeed(baseSeed + 100, i + 1);
      const { report } = await runPytestWithJsonReport({
        repoPath: ctx.repoPath,
        scratchDir,
        pytestArgs: [stats.moduleFile, "-n", "0"],
        seed,
      });
      const tests = report.tests ?? [];
      totalExecutions += tests.length;
      recordExecutions(ctx, tests.length);
      const idx = tests.findIndex((t) => t.nodeid === nodeId);
      const entry = idx >= 0 ? tests[idx] : undefined;
      if (entry?.outcome === "passed") {
        regimeC.passed += 1;
      } else {
        regimeC.failed += 1;
        regimeC.failingSeeds.push(seed);
        const tb = extractTraceback(entry);
        if (tb) lastTraceback = tb;
        if (firstFailedOrderPrefix === undefined && idx > 0) {
          firstFailedOrderPrefix = tests.slice(0, idx).map((t) => t.nodeid);
        }
      }
    }

    // Regime D: 5x Parallel contention (4 concurrent processes per round)
    for (let i = 0; i < 5; i++) {
      const seed = deterministicSeed(baseSeed + 200, i + 1);
      const runs = await Promise.all(
        Array.from({ length: 4 }, (_, workerIdx) =>
          runPytestWithJsonReport({
            repoPath: ctx.repoPath,
            scratchDir,
            pytestArgs: [nodeId, "-n", "0"],
            seed: seed + workerIdx,
          }),
        ),
      );
      totalExecutions += 4;
      recordExecutions(ctx, 4);
      const anyFailed = runs.some((r) => {
        const entry = (r.report.tests ?? []).find((t) => t.nodeid === nodeId);
        if (entry !== undefined && entry.outcome !== "passed") {
          const tb = extractTraceback(entry);
          if (tb) lastTraceback = tb;
          return true;
        }
        return false;
      });
      if (anyFailed) {
        regimeD.failed += 1;
        regimeD.failingSeeds.push(seed);
      } else {
        regimeD.passed += 1;
      }
    }

    let polluterNodeId: string | undefined;
    if (
      regimeA.passed === 5 &&
      regimeC.failed >= 1 &&
      firstFailedOrderPrefix !== undefined
    ) {
      polluterNodeId = await bisectOrderPolluter({
        repoPath: ctx.repoPath,
        scratchDir,
        targetNodeId: nodeId,
        prefixNodeIds: firstFailedOrderPrefix,
      });
    }

    const totalRuns = 25;
    const totalFails =
      stats.failed +
      regimeA.failed +
      regimeB.failed +
      regimeC.failed +
      regimeD.failed;
    const failureRate = totalFails / totalRuns;
    const wilsonLower95 = wilsonLowerBound95(totalFails, totalRuns);

    const isConfirmedFlaky =
      (totalFails > 0 && totalFails < totalRuns && wilsonLower95 > 0.01) ||
      (regimeA.passed === 5 && (regimeC.failed >= 1 || regimeD.failed >= 1));

    if (!isConfirmedFlaky) {
      if (totalFails === totalRuns) {
        deterministicFailures.push({ nodeId, moduleFile: stats.moduleFile });
      }
      continue;
    }

    const taskId = makeTaskId(ctx.repoSha, nodeId);
    const regimes = {
      isolated: regimeA,
      stressed: regimeB,
      shuffledModule: regimeC,
      parallel: regimeD,
    };
    const classificationHint = inferClassificationHint(nodeId, regimes, lastTraceback);
    const failingSeed =
      regimeC.failingSeeds[0] ??
      regimeD.failingSeeds[0] ??
      stats.failingSeeds[0];

    const tracebackArtifactPath = writeContentAddressedArtifact(
      ctx.artifactsDir,
      {
        taskId,
        nodeId,
        traceback: lastTraceback,
        regimes,
        polluterNodeId,
      },
    );

    const reproCommand =
      polluterNodeId !== undefined
        ? `pytest ${polluterNodeId} ${nodeId} -n 0 --randomly-dont-reorganize`
        : failingSeed !== undefined
          ? `pytest ${stats.moduleFile} -n 0 --randomly-seed=${failingSeed}`
          : `pytest ${nodeId} -n 4`;

    const evidence = FlakeEvidenceSchema.parse({
      taskId,
      nodeId,
      moduleFile: stats.moduleFile,
      baselineRuns: totalRuns,
      baselineFails: totalFails,
      failureRate,
      wilsonLower95,
      classificationHint,
      regimes,
      ...(polluterNodeId !== undefined ? { polluterNodeId } : {}),
      ...(failingSeed !== undefined ? { failingSeed } : {}),
      tracebackArtifactPath,
      reproCommand,
    });

    confirmedFlaky.push(evidence);

    ctx.logger?.log({
      shiftId: ctx.shiftId,
      role: "RUNNER",
      taskId,
      step: "DISCOVERY_CONFIRMED",
      checkpointHash: "--------",
      durationMs: 0,
      exitCode: 0,
      verdict: classificationHint,
      meta: {
        nodeId,
        baselineFails: totalFails,
        baselineRuns: totalRuns,
        wilsonLower95,
        polluterNodeId,
      },
    });
  }

  return {
    confirmedFlaky,
    deterministicFailures,
    totalExecutions,
  };
}

export async function runTargetedStress50(
  repoPath: string,
  nodeId: string,
  moduleFile: string,
  artifactsDir?: string,
): Promise<Stress50Result> {
  const scratchDir = artifactsDir
    ? join(artifactsDir, "scratch")
    : join(repoPath, ".nightshift-tmp");
  const baseSeed = 5000;

  const isolated: RegimeStats = { passed: 0, failed: 0, total: 20, failingSeeds: [] };
  const shuffled: RegimeStats = { passed: 0, failed: 0, total: 15, failingSeeds: [] };
  const parallel: RegimeStats = { passed: 0, failed: 0, total: 15, failingSeeds: [] };

  // 20 isolated runs: 8 normal, 4 Kiritimati, 4 Niue, 4 CPU jitter
  for (let i = 0; i < 20; i++) {
    const tzOverride =
      i >= 8 && i < 12
        ? "Pacific/Kiritimati"
        : i >= 12 && i < 16
          ? "Pacific/Niue"
          : undefined;
    const cpuJitter = i >= 16;

    const { report } = await runPytestWithJsonReport({
      repoPath,
      scratchDir,
      pytestArgs: [nodeId, "-n", "0"],
      dontReorganize: true,
      tzOverride,
      cpuJitter,
    });
    const entry = (report.tests ?? []).find((t) => t.nodeid === nodeId);
    if (entry?.outcome === "passed") {
      isolated.passed += 1;
    } else {
      isolated.failed += 1;
    }
  }

  // 15 shuffled module runs
  for (let i = 0; i < 15; i++) {
    const seed = deterministicSeed(baseSeed, i + 1);
    const { report } = await runPytestWithJsonReport({
      repoPath,
      scratchDir,
      pytestArgs: [moduleFile, "-n", "0"],
      seed,
    });
    const entry = (report.tests ?? []).find((t) => t.nodeid === nodeId);
    if (entry?.outcome === "passed") {
      shuffled.passed += 1;
    } else {
      shuffled.failed += 1;
      shuffled.failingSeeds.push(seed);
    }
  }

  // 15 parallel contention runs
  for (let i = 0; i < 15; i++) {
    const seed = deterministicSeed(baseSeed + 500, i + 1);
    const { report } = await runPytestWithJsonReport({
      repoPath,
      scratchDir,
      pytestArgs: [moduleFile, "-n", "4"],
      seed,
    });
    const entry = (report.tests ?? []).find((t) => t.nodeid === nodeId);
    if (entry?.outcome === "passed") {
      parallel.passed += 1;
    } else {
      parallel.failed += 1;
      parallel.failingSeeds.push(seed);
    }
  }

  const passed = isolated.passed + shuffled.passed + parallel.passed;
  const failed = isolated.failed + shuffled.failed + parallel.failed;
  return {
    passed,
    failed,
    total: 50,
    failingSeeds: [...shuffled.failingSeeds, ...parallel.failingSeeds],
    isolated,
    shuffled,
    parallel,
  };
}

export async function runFullRegression(
  repoPath: string,
  artifactsDir?: string,
  seed: number = (Date.now() >>> 0) || 1,
): Promise<FullRegressionResult> {
  const scratchDir = artifactsDir
    ? join(artifactsDir, "scratch")
    : join(repoPath, ".nightshift-tmp");

  const { result, report } = await runPytestWithJsonReport({
    repoPath,
    scratchDir,
    pytestArgs: ["-n", "4"],
    seed,
  });

  const passedCount = report.summary?.passed ?? 0;
  const failedCount = report.summary?.failed ?? 0;
  const totalCount = report.summary?.total ?? passedCount + failedCount;
  const passed = result.exitCode === 0 && failedCount === 0;

  return {
    passed,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    seed,
    passedCount,
    failedCount,
    totalCount,
    summary: `${passedCount}/${totalCount} passed (failed=${failedCount}, seed=${seed})`,
  };
}
