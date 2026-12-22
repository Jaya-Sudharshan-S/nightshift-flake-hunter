import { spawn } from "node:child_process";

export interface RunSubprocessOptions {
  cmd: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs: number;
  onStdout?: (chunk: string) => void;
  onChildStart?: (pid: number) => void;
  onChildExit?: (pid: number) => void;
  maxOutputBytes?: number;
}

export interface SubprocessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const SIGKILL_GRACE_MS = 5000;

export function buildNonInteractiveEnv(
  extra?: Record<string, string>,
): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") {
      base[key] = value;
    }
  }

  return {
    ...base,
    CI: "true",
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    PIP_NO_INPUT: "1",
    DEBIAN_FRONTEND: "noninteractive",
    PYTEST_ADDOPTS: "--color=no",
    ...(extra ?? {}),
  };
}

function appendBounded(
  current: Buffer,
  chunk: Buffer,
  maxBytes: number,
): Buffer {
  const combined = Buffer.concat([current, chunk]);
  if (combined.length <= maxBytes) {
    return combined;
  }
  return combined.subarray(combined.length - maxBytes);
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

export async function runSubprocess(
  opts: RunSubprocessOptions,
): Promise<SubprocessResult> {
  const startedAt = Date.now();
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const env = opts.env ?? buildNonInteractiveEnv();

  return await new Promise<SubprocessResult>((resolve) => {
    const child = spawn(opts.cmd, opts.args, {
      cwd: opts.cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const pid = child.pid;
    if (pid !== undefined && opts.onChildStart) {
      opts.onChildStart(pid);
    }

    let stdoutBuf: Buffer = Buffer.alloc(0);
    let stderrBuf: Buffer = Buffer.alloc(0);
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) {
        killProcessGroup(pid, "SIGTERM");
        killTimer = setTimeout(() => {
          killProcessGroup(pid, "SIGKILL");
        }, SIGKILL_GRACE_MS);
        killTimer.unref();
      } else {
        child.kill("SIGTERM");
      }
    }, opts.timeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf = appendBounded(stdoutBuf, chunk, maxOutputBytes);
      if (opts.onStdout) {
        opts.onStdout(chunk.toString("utf8"));
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf = appendBounded(stderrBuf, chunk, maxOutputBytes);
    });

    const finalize = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      if (pid !== undefined && opts.onChildExit) {
        opts.onChildExit(pid);
      }
      resolve({
        exitCode,
        signal,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: stdoutBuf.toString("utf8"),
        stderr: stderrBuf.toString("utf8"),
      });
    };

    child.on("error", (err: Error) => {
      stderrBuf = appendBounded(
        stderrBuf,
        Buffer.from(err.message, "utf8"),
        maxOutputBytes,
      );
      finalize(null, null);
    });

    child.on("close", (code, signal) => {
      finalize(code, signal);
    });
  });
}
