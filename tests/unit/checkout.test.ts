import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { syncCheckout } from "@hq/integrations";

it("publishes complete per-commit checkouts and preserves active readers during refresh", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hq-checkout-test-"));
  const repo = path.join(root, "fixture");
  const config = path.join(root, "gitconfig");
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
  try {
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    git("init", "-b", "main", repo);
    git("config", "--file", config, "url." + pathToFileURL(repo).href + ".insteadOf", "https://github.com/example/test.git");
    const commit = async (value: string) => {
      await writeFile(path.join(repo, "version"), value);
      git("-C", repo, "add", "version");
      git("-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", value);
    };
    const options = { workspacesDir: root, repoId: "test", owner: "example", name: "test", branch: "main", token: "fixture" };
    await commit("one");
    const first = await syncCheckout(options);
    await commit("two");
    const [second, duplicate] = await Promise.all([syncCheckout(options), syncCheckout(options)]);
    expect(duplicate).toEqual(second);
    expect(second.commit).not.toBe(first.commit);
    expect(await readFile(path.join(first.path, "version"), "utf8")).toBe("one");
    expect(await readFile(path.join(second.path, "version"), "utf8")).toBe("two");
    await expect(syncCheckout({ ...options, branch: "missing" })).rejects.toThrow("clone failed");
    expect((await readdir(path.dirname(first.path))).sort()).toEqual([first.commit, second.commit].sort());
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
