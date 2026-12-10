import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, expect, it } from "vitest";

const reader = path.resolve("packages/provider-adapters/src/repository-reader.mjs");
let repo: string;

beforeAll(async () => {
  repo = await mkdtemp(path.join(os.tmpdir(), "hq-reader-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  await writeFile(path.join(repo, "app.ts"), "const a = 1;\nexport function target() {}\nconst t = 'ghp_" + "a".repeat(36) + "';\n");
  await writeFile(path.join(repo, ".env"), "SECRET=1\n");
  await writeFile(path.join(repo, ".env.example"), "SECRET=\n");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  await writeFile(path.join(repo, "untracked.txt"), "nope\n");
});
afterAll(() => rm(repo, { recursive: true, force: true }));

async function session(args: string[], calls: { method: string; params?: unknown }[]) {
  const child = spawn(process.execPath, [reader, ...args], { stdio: ["pipe", "pipe", "ignore"] });
  const out = createInterface({ input: child.stdout });
  const replies: any[] = [];
  const done = new Promise<void>((resolve) => out.on("line", (l) => { replies.push(JSON.parse(l)); if (replies.length === calls.length) resolve(); }));
  calls.forEach((c, i) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...c }) + "\n"));
  await done;
  child.kill();
  return replies;
}

const call = (name: string, args: Record<string, unknown>) => ({ method: "tools/call", params: { name, arguments: args } });

it("serves only tracked files with numbered lines, redacting tokens and refusing secret files", async () => {
  const [list, read, env, example, untracked] = await session([repo], [
    call("list_files", {}), call("read_file", { path: "app.ts", startLine: 2 }), call("read_file", { path: ".env" }),
    call("read_file", { path: ".env.example" }), call("read_file", { path: "untracked.txt" }),
  ]);
  expect(JSON.parse(list.result.content[0].text).paths.sort()).toEqual([".env", ".env.example", "app.ts"]);
  const text = read.result.content[0].text;
  expect(text).toContain("2: export function target() {}");
  expect(text).not.toContain("1: const a");
  expect(text).toContain("[REDACTED:github_token]");
  expect(env.error.message).toMatch(/secrets/);
  expect(example.result.content[0].text).toContain("1: SECRET=");
  expect(untracked.error).toBeDefined();
});

it("exposes the Vercel snapshot tool only when the backend supplies a snapshot", async () => {
  const snap = path.join(repo, "..", `vercel-${Date.now()}.json`);
  await writeFile(snap, JSON.stringify({ deployments: [{ id: "dpl_1", state: "READY" }] }));
  try {
    const [tools, info] = await session(["", snap], [{ method: "tools/list" }, call("vercel_deployment_info", {})]);
    expect(tools.result.tools.map((t: { name: string }) => t.name)).toEqual(["vercel_deployment_info"]);
    expect(info.result.content[0].text).toContain("dpl_1");
    const [none] = await session([repo], [{ method: "tools/list" }]);
    expect(none.result.tools.map((t: { name: string }) => t.name)).toEqual(["list_files", "read_file"]);
  } finally {
    await rm(snap, { force: true });
  }
});
