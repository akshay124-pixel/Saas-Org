import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { artifacts, missions, products, repositories, testRuns, users } from "@hq/database";
import { buildApp } from "../../apps/api/src/app";
import { hashPassword } from "../../apps/api/src/auth";
import { createInfra } from "@hq/orchestration";
import { loadConfig, sha256 } from "@hq/shared";
import { createTestContext, seedOrg, TEST_URL } from "./harness";

const exec = promisify(execFile);
it.skipIf(!process.env.TEST_QA_IMAGE)("records real passing and failing offline Node tests as mission artifacts", async () => {
  const h = createTestContext();
  const root = await mkdtemp(path.join(os.tmpdir(), "hq-qa-"));
  const config = loadConfig({ NODE_ENV: "test", HQ_MASTER_KEY: Buffer.alloc(32).toString("base64"), DATABASE_URL: TEST_URL, HQ_QA_ENABLED: "true" });
  const infra = createInfra(process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6380/1");
  const app = await buildApp({ config, infra, ctx: h.ctx });
  try {
    const { org, user } = await seedOrg(h.ctx);
    const [product] = await h.ctx.db.insert(products).values({ organizationId: org.id, name: "QA", slug: "qa" }).returning();
    const repoId = randomUUID();
    const commit = "a".repeat(40);
    const snapshot = path.join(root, "snapshots", repoId, commit);
    await mkdir(snapshot, { recursive: true });
    await writeFile(path.join(snapshot, "pass.cjs"), 'require("node:test")("isolated", () => { require("node:fs").writeFileSync("output.txt", "ok"); });');
    await writeFile(path.join(snapshot, "fail.cjs"), 'require("node:test")("failure", () => { throw Error("intentional failure") });');
    await h.ctx.db.insert(repositories).values({ id: repoId, organizationId: org.id, productId: product!.id, owner: "fixture", name: "qa",
      url: "https://example.test/qa", analysis: { commit, localPath: snapshot } });
    const [mission] = await h.ctx.db.insert(missions).values({ organizationId: org.id, productId: product!.id, title: "QA", objective: "Test" }).returning();
    const run = (file: string, ...args: string[]) => exec(process.execPath, ["--import", "tsx", "scripts/qa-mission.ts", org.id, mission!.id, file, ...args],
      { env: { ...process.env, DATABASE_URL: TEST_URL, HQ_WORKSPACES_DIR: root, HQ_QA_IMAGE: process.env.TEST_QA_IMAGE } });
    await run("pass.cjs");
    await expect(run("fail.cjs")).rejects.toMatchObject({ code: 1 });
    const fix = [
      "diff --git a/answer.cjs b/answer.cjs", "--- a/answer.cjs", "+++ b/answer.cjs",
      "@@ -1 +1 @@", "-module.exports = 1;", "+module.exports = 2;", "",
    ].join("\n");
    await writeFile(path.join(snapshot, "answer.cjs"), "module.exports = 1;\n");
    await writeFile(path.join(snapshot, "answer.test.cjs"), 'require("node:assert/strict").equal(require("./answer.cjs"), 2);');
    const [diff] = await h.ctx.db.insert(artifacts).values({ organizationId: org.id, missionId: mission!.id,
      kind: "diff", title: "Correct answer", content: fix, sha256: sha256(fix),
      metadata: { productId: product!.id, repositoryId: repoId, baseCommit: commit } }).returning();
    const password = "test-local-password-123";
    await h.ctx.db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, user.id));
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: user.email, password } });
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": login.json().csrfToken };
    const queue = () => app.inject({ method: "POST", url: `/api/missions/${mission!.id}/qa`, headers,
      payload: { file: "answer.test.cjs", patchId: diff!.id } });
    expect((await queue()).statusCode).toBe(200);
    expect((await queue()).statusCode).toBe(409);
    await exec(process.execPath, ["--import", "tsx", "scripts/qa-worker.ts", "--once"],
      { env: { ...process.env, DATABASE_URL: TEST_URL, HQ_WORKSPACES_DIR: root, HQ_QA_ENABLED: "true", HQ_QA_IMAGE: process.env.TEST_QA_IMAGE } });
    expect(await readFile(path.join(snapshot, "answer.cjs"), "utf8")).toBe("module.exports = 1;\n");
    const rows = await h.ctx.db.select({ status: testRuns.status, content: artifacts.content }).from(testRuns)
      .innerJoin(artifacts, eq(artifacts.id, testRuns.logArtifactId)).where(eq(testRuns.missionId, mission!.id));
    expect(rows.map(r => r.status).sort()).toEqual(["failed", "passed", "passed"]);
    expect(rows.find(r => r.status === "failed")?.content).toContain("intentional failure");
  } finally {
    await app.close();
    await infra.close();
    await h.dbh.close();
    await rm(root, { recursive: true, force: true });
  }
}, 150_000);
