// Operator-triggered QA for a single mission. Runs on the workspace host with local Docker access.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { artifacts, createDb, missions, organizations, testRuns } from "@hq/database";
import { appendAudit, productContext } from "@hq/orchestration";
import { runProcess } from "@hq/provider-adapters";
import { QaTestFile, redact, sha256 } from "@hq/shared";

const [organizationId, missionId, file, patchId] = process.argv.slice(2);
if (!organizationId || !missionId || !file || !QaTestFile.safeParse(file).success) {
  throw new Error("Usage: qa:mission <organization-id> <mission-id> <relative-node-test-file> [diff-artifact-id]");
}
const image = process.env.HQ_QA_IMAGE;
if (!image || image.startsWith("-")) throw new Error("Set HQ_QA_IMAGE to a locally cached, trusted Node image");
const dbh = createDb();
const org = organizationId;
const mission = missionId;
try {
  const [row] = await dbh.db.select().from(missions).where(and(eq(missions.id, mission), eq(missions.organizationId, org)));
  if (!row) throw new Error("Mission not found");
  const context = await productContext(dbh.db, org, row.productId);
  const [patch] = patchId ? await dbh.db.select().from(artifacts).where(and(eq(artifacts.id, patchId),
    eq(artifacts.organizationId, org), eq(artifacts.missionId, mission), eq(artifacts.kind, "diff"))) : [];
  if (patchId && (!patch?.content || patch.metadata.repositoryId !== context?.repo?.id ||
      patch.metadata.productId !== row.productId || sha256(patch.content) !== patch.sha256)) throw new Error("Invalid mission patch");
  const jobId = process.env.HQ_QA_RUN_ID;
  const [job] = jobId ? await dbh.db.select().from(testRuns).where(and(eq(testRuns.id, jobId), eq(testRuns.organizationId, org),
    eq(testRuns.missionId, mission), eq(testRuns.status, "running"))) : [];
  if (jobId && (!job?.request || job.request.file !== file || job.request.patchId !== patchId ||
      job.request.repositoryId !== context?.repo?.id || (patch && job.request.baseCommit !== patch.metadata.baseCommit))) {
    throw new Error("QA request no longer matches this repository");
  }
  const commit = job?.request?.baseCommit ?? (patch ? patch.metadata.baseCommit : context?.repo?.analysis?.commit);
  if (!context?.repo || !context.localPath || typeof commit !== "string" || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(commit)) {
    throw new Error("Refresh the product checkout before QA");
  }
  const root = await realpath(path.resolve(process.env.HQ_WORKSPACES_DIR ?? "./var/workspaces", "snapshots"));
  const snapshot = path.join(root, context.repo.id, commit);
  if (await realpath(snapshot) !== snapshot || snapshot.includes(",")) throw new Error("Invalid snapshot path");
  if (!patch) {
    const target = await realpath(path.join(snapshot, file));
    if (!target.startsWith(snapshot + path.sep)) throw new Error("Test file is outside the snapshot");
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  let stopReason: string | undefined;
  async function checkMission() {
    const [state] = await dbh.db.select({ status: missions.status, stopped: organizations.killSwitchEngaged })
      .from(missions).innerJoin(organizations, eq(organizations.id, missions.organizationId))
      .where(and(eq(missions.id, mission), eq(missions.organizationId, org)));
    if (!state || state.stopped || ["CANCELLED", "PAUSED"].includes(state.status)) {
      stopReason = "Mission paused, cancelled, missing, or organization stopped";
      controller.abort();
    }
  }
  await checkMission();
  if (stopReason) throw new Error(stopReason);
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      await checkMission();
    } catch {
      stopReason = "Mission state unavailable";
      controller.abort();
    } finally {
      checking = false;
    }
  }, 2000);
  const name = "hq-qa-" + randomUUID();
  const docker = (args: string[], timeoutMs: number, signal = controller.signal, stdin?: string) =>
    runProcess({ command: "docker", args, timeoutMs, signal, stdin, maxOutputBytes: 96_000 });
  const command = "node --test ./" + file;
  try {
    const result = await docker([
      "run", "-i", "--rm", "--pull=never", "--name", name, "--network=none", "--read-only",
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=65534:65534",
      "--pids-limit=64", "--cpus=1", "--memory=256m", "--memory-swap=256m",
      "--tmpfs", "/work:rw,nosuid,nodev,size=64m,mode=1777", "--workdir=/work",
      "--mount", `type=bind,source=${snapshot},target=/source,readonly`,
      "--log-driver=none", "--entrypoint=timeout", image, "--kill-after=5s", "110s", "/bin/sh",
      "-ec", 'cp -R /source/. /work/ || exit 125; if [ "$2" = patch ]; then git apply --whitespace=nowarn - || exit 125; fi; exec node --test "./$1"', "qa", file, patch ? "patch" : "baseline",
    ], 120_000, controller.signal, patch?.content ?? undefined);
    const status = result.timedOut || result.cancelled || result.exitCode === null || result.exitCode >= 124
      ? "error" : result.exitCode === 0 ? "passed" : "failed";
    const content = redact([`Commit: ${commit}`, `Command: ${command}`, `Status: ${status}`,
      `Exit: ${result.exitCode}; timed out: ${result.timedOut}; cancelled: ${result.cancelled}`,
      stopReason ?? "", result.stdout, result.stderr].join("\n")).replaceAll("\0", "").slice(0, 180_000);
    const runId = await dbh.db.transaction(async tx => {
      const [log] = await tx.insert(artifacts).values({ organizationId: org, missionId: mission,
        kind: "test_report", title: "Sandbox QA: " + file, mimeType: "text/plain", content, sizeBytes: Buffer.byteLength(content),
        sha256: sha256(content), metadata: { commit, image, status, patchId: patch?.id, patchHash: patch?.sha256 } }).returning({ id: artifacts.id });
      const [run] = jobId ? await tx.update(testRuns).set({ status, logArtifactId: log!.id })
        .where(and(eq(testRuns.id, jobId), eq(testRuns.status, "running"))).returning({ id: testRuns.id }) : await tx.insert(testRuns).values({ organizationId: org, missionId: mission, productId: row.productId,
        source: "sandbox", status, command, logArtifactId: log!.id }).returning({ id: testRuns.id });
      if (!run) throw new Error("Test run is no longer active");
      await appendAudit(tx, { organizationId: org, actorType: "system", action: "qa.sandbox", targetType: "test_run",
        targetId: run!.id, metadata: { missionId: mission, status, commit } });
      return run!.id;
    });
    console.log(`QA ${status}; run ${runId}; commit ${commit}`);
    if (status !== "passed") process.exitCode = 1;
  } finally {
    clearInterval(timer);
    await docker(["rm", "-f", name], 15_000, new AbortController().signal);
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
} finally {
  await dbh.close();
}
