/**
 * Real provider verification: runs ONE small, tool-less, structured-output execution through a
 * provider adapter exactly as the worker would, and prints the normalized result.
 *
 *   pnpm verify:provider claude-code [model]     (default model: haiku — cheapest tier)
 *   pnpm verify:provider codex
 *
 * Uses the CLI's own login (subscription or API key, as reported by the CLI). Never uses a
 * paid API key from HQ configuration. Sends no repository content.
 */
import { randomUUID } from "node:crypto";
import { providerRegistry } from "@hq/provider-adapters";
import { TaskResult, jsonSchemaFor } from "@hq/shared";

const key = process.argv[2] ?? "claude-code";
const model = process.argv[3] ?? (key === "claude-code" ? "haiku" : null);
const adapter = providerRegistry({ enableTestProvider: false }).get(key);
if (!adapter || (adapter.mode !== "subscription" && adapter.mode !== "local")) {
  console.error(`Only CLI/local providers can be verified with this script (got ${key}).`);
  process.exit(2);
}

const health = await adapter.healthCheck({});
console.log("health:", JSON.stringify(health));
if (health.status !== "healthy") process.exit(1);

const events: string[] = [];
const started = Date.now();
const result = await adapter.execute(
  {
    executionId: randomUUID(),
    systemPrompt: "You are a verification probe for Start Now HQ. Follow the output schema exactly. Be brief.",
    prompt: "Return a task result whose deliverable is one sentence confirming you can produce structured output. Set status to completed, confidence to high, and leave lists empty.",
    jsonSchema: jsonSchemaFor("task_result"),
    model,
    cwd: null,
    tools: { workspaceRead: false, workspaceWrite: false, runCommands: [], webAccess: false },
    timeoutSec: 180,
    signal: AbortSignal.timeout(200_000),
    onEvent: (e) => events.push(e.type),
  },
  {},
);
const ms = Date.now() - started;
console.log("events:", [...new Set(events)].join(", "));
if (!result.ok) {
  console.log("result: FAILED", JSON.stringify(result.error));
  process.exit(1);
}
const parsed = TaskResult.safeParse(result.output);
console.log("schema valid:", parsed.success);
console.log("deliverable:", parsed.success ? parsed.data.deliverable : JSON.stringify(result.output).slice(0, 300));
console.log("usage:", JSON.stringify(result.usage), "model:", result.model ?? model, `wall: ${ms}ms`);
process.exit(parsed.success ? 0 : 1);
