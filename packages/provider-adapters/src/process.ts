import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export interface RunOptions {
  command: string;
  args: string[];
  cwd?: string;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  maxOutputBytes?: number;
}

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

/** Kill an entire process tree (Windows needs taskkill /T to reach grandchildren). */
export function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/**
 * Spawns a process without a shell (no argument injection), streams stdout line by line,
 * enforces a timeout and honours AbortSignal cancellation by killing the process tree.
 */
export function runProcess(o: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const max = o.maxOutputBytes ?? 20 * 1024 * 1024;
  return new Promise((resolve) => {
    const opts: SpawnOptions = {
      cwd: o.cwd,
      env: o.env ?? process.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    };
    const child = spawn(o.command, o.args, opts);
    let stdout = "";
    let stderr = "";
    let outBuf = "";
    let errBuf = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal.removeEventListener("abort", onAbort);
      if (outBuf && o.onStdoutLine) o.onStdoutLine(outBuf);
      if (errBuf && o.onStderrLine) o.onStderrLine(errBuf);
      resolve({ exitCode, stdout, stderr, timedOut, cancelled, durationMs: Date.now() - started });
    };
    const onAbort = () => {
      cancelled = true;
      killTree(child.pid);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, o.timeoutMs);
    if (o.signal.aborted) onAbort();
    else o.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < max) stdout += chunk;
      if (!o.onStdoutLine) return;
      outBuf += chunk;
      let idx: number;
      while ((idx = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, idx).replace(/\r$/, "");
        outBuf = outBuf.slice(idx + 1);
        if (line) o.onStdoutLine(line);
      }
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < max) stderr += chunk;
      if (!o.onStderrLine) return;
      errBuf += chunk;
      let idx: number;
      while ((idx = errBuf.indexOf("\n")) >= 0) {
        const line = errBuf.slice(0, idx).replace(/\r$/, "");
        errBuf = errBuf.slice(idx + 1);
        if (line) o.onStderrLine(line);
      }
    });
    child.on("error", (err) => {
      stderr += `\n${err.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
    if (o.stdin !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(o.stdin, "utf8");
    } else child.stdin?.end();
  });
}

/** Resolve an executable on PATH (no shell). Returns null when not found. */
export function which(name: string): string | null {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}
