import { afterEach, expect, it, vi } from "vitest";
import { codexAdapter } from "@hq/provider-adapters";
import { runProcess, type RunResult } from "../../packages/provider-adapters/src/process";

vi.mock("../../packages/provider-adapters/src/process", async (load) => ({
  ...await load<typeof import("../../packages/provider-adapters/src/process")>(),
  runProcess: vi.fn(),
}));

const result = (stderr: string, exitCode = 0): RunResult => ({ stderr, stdout: "", exitCode, cancelled: false, timedOut: false, durationMs: 1 });
afterEach(() => vi.resetAllMocks());

it("uses worker login status and version to distinguish subscription and API billing", async () => {
  for (const [login, mode] of [["Logged in using ChatGPT", "subscription"], ["Logged in using an API key", "api"]]) {
    vi.mocked(runProcess).mockResolvedValueOnce(result(login!)).mockResolvedValueOnce({ ...result(""), stdout: "codex-cli 0.175.0" });
    const health = await codexAdapter.healthCheck({ binaryPath: "/worker/bin/codex" });
    expect(health).toMatchObject({ status: "healthy", detail: { effectiveMode: mode, version: "codex-cli 0.175.0" } });
  }
});

it("rejects a failed login command even if stderr mentions ChatGPT", async () => {
  vi.mocked(runProcess).mockResolvedValueOnce(result("ChatGPT login failed", 1));
  expect((await codexAdapter.healthCheck({ binaryPath: "/worker/bin/codex" })).status).toBe("unavailable");
  expect(runProcess).toHaveBeenCalledTimes(1);
});
