import { statfsSync } from "node:fs";

export const MAX_REMEDIATION_ATTEMPTS = 3;
export const PROVIDER_FAILURE_THRESHOLD = 5;
export const PROVIDER_OPEN_DURATION_MS = 10 * 60 * 1000;
export const SONAR_TIMEOUT_THRESHOLD = 3;
export const SONAR_DEFER_DURATION_MS = 15 * 60 * 1000;

interface ProviderBreakerState {
  consecutiveFailures: number;
  openUntilMs: number;
}

export interface ResourceCheckOptions {
  minFreeDiskMb?: number;
  maxRssMb?: number;
  workspaceDir: string;
}

export interface ResourceCheckResult {
  ok: boolean;
  freeDiskMb: number;
  rssMb: number;
  violations: string[];
}

export function isTransientProviderFailure(
  exitCode?: number | null,
  httpStatus?: number | null,
): boolean {
  if (exitCode === 75) {
    return true;
  }
  if (httpStatus === 429) {
    return true;
  }
  if (httpStatus !== undefined && httpStatus !== null && httpStatus >= 500 && httpStatus < 600) {
    return true;
  }
  return false;
}

export function computeBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(0, attempt);
  const baseMs = Math.min(300_000, 5_000 * 2 ** safeAttempt);
  const jitter = 0.5 + Math.random() * 0.5;
  return Math.round(baseMs * jitter);
}

export function shouldQuarantineTask(attemptCount: number): boolean {
  return attemptCount >= MAX_REMEDIATION_ATTEMPTS;
}

export function checkResources(opts: ResourceCheckOptions): ResourceCheckResult {
  const minFreeDiskMb = opts.minFreeDiskMb ?? 1500;
  const maxRssMb = opts.maxRssMb ?? 4096;

  const stats = statfsSync(opts.workspaceDir);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const freeDiskMb = Math.round(freeBytes / (1024 * 1024));
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

  const violations: string[] = [];
  if (freeDiskMb < minFreeDiskMb) {
    violations.push(
      `Low free disk space: ${freeDiskMb} MB < ${minFreeDiskMb} MB`,
    );
  }
  if (rssMb > maxRssMb) {
    violations.push(`High RSS memory: ${rssMb} MB > ${maxRssMb} MB`);
  }

  return {
    ok: violations.length === 0,
    freeDiskMb,
    rssMb,
    violations,
  };
}

export class CircuitBreakerRegistry {
  private readonly providers = new Map<string, ProviderBreakerState>();
  private sonarConsecutiveTimeouts = 0;
  private sonarDeferUntilMs = 0;

  private getOrCreateProvider(provider: string): ProviderBreakerState {
    let state = this.providers.get(provider);
    if (state === undefined) {
      state = { consecutiveFailures: 0, openUntilMs: 0 };
      this.providers.set(provider, state);
    }
    return state;
  }

  recordProviderSuccess(provider: string): void {
    const state = this.getOrCreateProvider(provider);
    state.consecutiveFailures = 0;
    state.openUntilMs = 0;
  }

  recordProviderFailure(
    provider: string,
    exitCode?: number | null,
    httpStatus?: number | null,
    nowMs: number = Date.now(),
  ): boolean {
    const state = this.getOrCreateProvider(provider);
    if (!isTransientProviderFailure(exitCode, httpStatus) && exitCode === 0) {
      return false;
    }
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= PROVIDER_FAILURE_THRESHOLD) {
      state.openUntilMs = nowMs + PROVIDER_OPEN_DURATION_MS;
      return true;
    }
    return false;
  }

  isProviderOpen(provider: string, nowMs: number = Date.now()): boolean {
    const state = this.providers.get(provider);
    if (state === undefined) {
      return false;
    }
    return state.openUntilMs > nowMs;
  }

  selectProvider(
    primary: string,
    fallback: string,
    nowMs: number = Date.now(),
  ): string | null {
    if (!this.isProviderOpen(primary, nowMs)) {
      return primary;
    }
    if (!this.isProviderOpen(fallback, nowMs)) {
      return fallback;
    }
    return null;
  }

  recordSonarSuccess(): void {
    this.sonarConsecutiveTimeouts = 0;
    this.sonarDeferUntilMs = 0;
  }

  recordSonarTimeout(nowMs: number = Date.now()): boolean {
    this.sonarConsecutiveTimeouts += 1;
    if (this.sonarConsecutiveTimeouts >= SONAR_TIMEOUT_THRESHOLD) {
      this.sonarDeferUntilMs = nowMs + SONAR_DEFER_DURATION_MS;
      return true;
    }
    return false;
  }

  shouldDeferSonar(nowMs: number = Date.now()): boolean {
    return this.sonarDeferUntilMs > nowMs;
  }
}
