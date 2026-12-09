import { setTimeout as delay } from "node:timers/promises";
import { and, asc, eq, lt } from "drizzle-orm";
import { createDb, testRuns } from "@hq/database";
import { runProcess } from "@hq/provider-adapters";
import { redact } from "@hq/shared";

if (process.env.HQ_QA_ENABLED !== "true" || !process.env.HQ_QA_IMAGE) {
  throw new Error("Configure HQ_QA_ENABLED=true and HQ_QA_IMAGE on the QA host");
}
const dbh = createDb();
const stopping = new AbortController();
process.on("SIGINT", () => stopping.abort());
process.on("SIGTERM", () => stopping.abort());

async function runNext() {
  // The container has a 110-second deadline, even if the supervising process disappears.
  await dbh.db.update(testRuns).set({ status: "error", error: "QA host stopped during execution" }).where(and(
    eq(testRuns.source, "sandbox"), eq(testRuns.status, "running"), lt(testRuns.startedAt, new Date(Date.now() - 600_000))));
  const job = await dbh.db.transaction(async tx => {
    const [row] = await tx.select().from(testRuns).where(and(eq(testRuns.status, "queued"), eq(testRuns.source, "sandbox")))
      .orderBy(asc(testRuns.createdAt)).limit(1).for("update", { skipLocked: true });
    if (row) await tx.update(testRuns).set({ status: "running", startedAt: new Date() }).where(eq(testRuns.id, row.id));
    return row;
  });
  if (!job) return false;
  let error = "Incomplete QA request";
  if (job.missionId && job.request) {
    const args = ["--import", "tsx", "scripts/qa-mission.ts", job.organizationId, job.missionId, job.request.file];
    if (job.request.patchId) args.push(job.request.patchId);
    const result = await runProcess({ command: process.execPath, args, env: { ...process.env, HQ_QA_RUN_ID: job.id },
      timeoutMs: 165_000, signal: stopping.signal, maxOutputBytes: 4000 });
    error = result.cancelled ? "QA host stopped" : result.timedOut ? "QA host timed out" : "QA could not complete. Check the host log.";
    if (result.stderr) console.error(redact(result.stderr).slice(0, 1500));
  }
  // A finished child has already saved its status and artifact together.
  await dbh.db.update(testRuns).set({ status: "error", error }).where(and(eq(testRuns.id, job.id), eq(testRuns.status, "running")));
  return true;
}

try {
  do {
    const found = await runNext();
    if (process.argv.includes("--once")) break;
    if (!found && !stopping.signal.aborted) await delay(2000);
  } while (!stopping.signal.aborted);
} finally {
  await dbh.close();
}
